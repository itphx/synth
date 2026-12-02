/**
 * ADR-149/ADR-155 п. 6: планировщик автовосстановления при старте инстанса.
 *
 * Контракты:
 *  - корень (нет `parentId`/`sessionOrigin === 'subagent'`) → `resume-main`;
 *  - ребёнок, чей `parentCallId` открыт у родителя (`parentOpenCalls`) →
 *    `replay-by-parent` (сам не запускается);
 *  - ребёнок-сирота (вызов закрыт / связка неизвестна) → `repair-only`;
 *  - отказ по бюджету → `deny` с причиной (`disabled`/`attempts`/
 *    `crash_loop`), приоритет выше любой классификации;
 *  - порядок планов совпадает с порядком сессий во входе;
 *  - бюджет собирается из секции `recovery` конфига, при её отсутствии —
 *    дефолты.
 */
import { describe, it, expect } from 'vitest';
import type { SessionRecoveryState } from '@itphx/synth-shared';
import type { RecoveryBudgetConfig } from './recovery.js';
import {
  planBootRecovery,
  isChildSession,
  isReplayedByParent,
  resolveRecoveryBudget,
  DEFAULT_RECOVERY_BUDGET,
} from './recovery-boot.js';

const BASE_CFG: RecoveryBudgetConfig = {
  autoResume: true,
  maxAttempts: 3,
  windowMinutes: 10,
  maxRestarts: 3,
};

const NOW = new Date('2026-11-18T12:00:00.000Z');

/** Метка попытки «N минут назад» относительно `NOW`. */
function minutesAgo(minutes: number): string {
  return new Date(NOW.getTime() - minutes * 60_000).toISOString();
}

describe('planBootRecovery: вид возобновления (ADR-149/ADR-155 п. 6)', () => {
  it('корень (нет parentId) → resume-main', () => {
    const plans = planBootRecovery({
      sessions: [{ id: 's1' }],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans).toEqual([{ action: 'resume-main', sessionId: 's1' }]);
  });

  it('корень с явным user-origin → resume-main', () => {
    const plans = planBootRecovery({
      sessions: [{ id: 's1', sessionOrigin: 'user' }],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans).toEqual([{ action: 'resume-main', sessionId: 's1' }]);
  });

  it('ребёнок с открытым вызовом родителя → replay-by-parent', () => {
    const plans = planBootRecovery({
      sessions: [{
        id: 'c1',
        parentId: 's1',
        sessionOrigin: 'subagent',
        parentCallId: 'call_1',
        parentOpenCalls: ['call_0', 'call_1'],
      }],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans).toEqual([{ action: 'replay-by-parent', sessionId: 'c1' }]);
  });

  it('ребёнок, чей вызов родителя уже закрыт → repair-only', () => {
    const plans = planBootRecovery({
      sessions: [{
        id: 'c1',
        parentId: 's1',
        sessionOrigin: 'subagent',
        parentCallId: 'call_1',
        parentOpenCalls: ['call_0'],
      }],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans).toEqual([{ action: 'repair-only', sessionId: 'c1' }]);
  });

  it('ребёнок без durable-связки (`parentCallId` неизвестен) → repair-only', () => {
    const plans = planBootRecovery({
      sessions: [{ id: 'c2', sessionOrigin: 'subagent', parentOpenCalls: ['call_1'] }],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans).toEqual([{ action: 'repair-only', sessionId: 'c2' }]);
  });

  it('смешанный набор в одном плане: корень, доигрывание родителем, сирота, deny', () => {
    const exhausted: SessionRecoveryState = { attempts: 3, attemptsAt: [minutesAgo(1)] };
    const plans = planBootRecovery({
      sessions: [
        { id: 'root' },
        { id: 'child-replay', parentId: 'root', parentCallId: 'call_a', parentOpenCalls: ['call_a'] },
        { id: 'child-orphan', parentId: 'root', parentCallId: 'call_b', parentOpenCalls: [] },
        { id: 'root-denied', recovery: exhausted },
      ],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans.map((p) => [p.action, p.sessionId])).toEqual([
      ['resume-main', 'root'],
      ['replay-by-parent', 'child-replay'],
      ['repair-only', 'child-orphan'],
      ['deny', 'root-denied'],
    ]);
  });

  it('deny приоритетнее классификации: ребёнок с открытым вызовом, но исчерпан бюджет → deny', () => {
    const exhausted: SessionRecoveryState = { attempts: 3, attemptsAt: [minutesAgo(1)] };
    const plans = planBootRecovery({
      sessions: [{
        id: 'c1',
        parentId: 's1',
        parentCallId: 'call_1',
        parentOpenCalls: ['call_1'],
        recovery: exhausted,
      }],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans).toEqual([{ action: 'deny', sessionId: 'c1', reason: 'attempts' }]);
  });

  it('isChildSession: оба признака дочерней сессии', () => {
    expect(isChildSession({})).toBe(false);
    expect(isChildSession({ sessionOrigin: 'user' })).toBe(false);
    expect(isChildSession({ parentId: 'p' })).toBe(true);
    expect(isChildSession({ sessionOrigin: 'subagent' })).toBe(true);
  });

  it('isReplayedByParent: только точное совпадение с открытым вызовом', () => {
    expect(isReplayedByParent({ parentCallId: 'call_1', parentOpenCalls: ['call_1'] })).toBe(true);
    expect(isReplayedByParent({ parentCallId: 'call_2', parentOpenCalls: ['call_1'] })).toBe(false);
    expect(isReplayedByParent({ parentCallId: 'call_1' })).toBe(false);
    expect(isReplayedByParent({ parentOpenCalls: ['call_1'] })).toBe(false);
    expect(isReplayedByParent({ parentCallId: '   ', parentOpenCalls: ['   '] })).toBe(false);
  });
});

describe('planBootRecovery: отказ по бюджету (ADR-149)', () => {
  it('autoResume=false → deny(disabled)', () => {
    const plans = planBootRecovery({
      sessions: [{ id: 's1' }, { id: 'c1', parentId: 's1' }],
      config: { ...BASE_CFG, autoResume: false },
      now: NOW,
    });
    expect(plans).toEqual([
      { action: 'deny', sessionId: 's1', reason: 'disabled' },
      { action: 'deny', sessionId: 'c1', reason: 'disabled' },
    ]);
  });

  it('attempts >= maxAttempts → deny(attempts)', () => {
    const recovery: SessionRecoveryState = { attempts: 3, attemptsAt: [minutesAgo(1)] };
    const plans = planBootRecovery({
      sessions: [{ id: 's1', recovery }],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans).toEqual([{ action: 'deny', sessionId: 's1', reason: 'attempts' }]);
  });

  it('попыток в окне >= maxRestarts → deny(crash_loop)', () => {
    const recovery: SessionRecoveryState = {
      attempts: 2,
      attemptsAt: [minutesAgo(9), minutesAgo(5), minutesAgo(1)],
    };
    const plans = planBootRecovery({
      sessions: [{ id: 's1', recovery }],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans).toEqual([{ action: 'deny', sessionId: 's1', reason: 'crash_loop' }]);
  });

  it('приоритет: исчерпанные попытки проверяются раньше crash-loop', () => {
    const recovery: SessionRecoveryState = {
      attempts: 5,
      attemptsAt: [minutesAgo(1), minutesAgo(2), minutesAgo(3)],
    };
    const plans = planBootRecovery({
      sessions: [{ id: 's1', recovery }],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans).toEqual([{ action: 'deny', sessionId: 's1', reason: 'attempts' }]);
  });

  it('бюджет ребёнка — тот же, что у основной сессии', () => {
    const recovery: SessionRecoveryState = { attempts: 3, attemptsAt: [minutesAgo(1)] };
    const plans = planBootRecovery({
      sessions: [{ id: 'c1', parentId: 's1', recovery }],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans).toEqual([{ action: 'deny', sessionId: 'c1', reason: 'attempts' }]);
  });

  it('попытки вне окна crash-loop не блокируют возобновление', () => {
    const recovery: SessionRecoveryState = {
      attempts: 2,
      attemptsAt: [minutesAgo(60), minutesAgo(30), minutesAgo(11)],
    };
    const plans = planBootRecovery({
      sessions: [{ id: 's1', recovery }],
      config: BASE_CFG,
      now: NOW,
    });
    expect(plans).toEqual([{ action: 'resume-main', sessionId: 's1' }]);
  });
});

describe('resolveRecoveryBudget (секция `recovery` конфига)', () => {
  it('секция не найдена → дефолты', () => {
    expect(resolveRecoveryBudget(undefined)).toEqual(DEFAULT_RECOVERY_BUDGET);
    expect(resolveRecoveryBudget({})).toEqual(DEFAULT_RECOVERY_BUDGET);
  });

  it('сама секция recovery', () => {
    const budget = resolveRecoveryBudget({
      autoResume: false,
      maxAttempts: 5,
      crashLoop: { windowMinutes: 30, maxRestarts: 7 },
    });
    expect(budget).toEqual({
      autoResume: false,
      maxAttempts: 5,
      windowMinutes: 30,
      maxRestarts: 7,
    });
  });

  it('объект с полем recovery', () => {
    const budget = resolveRecoveryBudget({
      recovery: { autoResume: true, maxAttempts: 2, crashLoop: { windowMinutes: 5, maxRestarts: 2 } },
    });
    expect(budget).toEqual({
      autoResume: true,
      maxAttempts: 2,
      windowMinutes: 5,
      maxRestarts: 2,
    });
  });

  it('объект с полем synth.recovery (managed-конфиг)', () => {
    const budget = resolveRecoveryBudget({
      synth: {
        recovery: { autoResume: false, maxAttempts: 1, crashLoop: { windowMinutes: 2, maxRestarts: 2 } },
      },
    });
    expect(budget).toEqual({
      autoResume: false,
      maxAttempts: 1,
      windowMinutes: 2,
      maxRestarts: 2,
    });
  });

  it('невалидные значения → дефолт (fail-safe)', () => {
    const budget = resolveRecoveryBudget({
      recovery: { autoResume: 'да', maxAttempts: 0, crashLoop: { windowMinutes: -1 } },
    });
    expect(budget).toEqual(DEFAULT_RECOVERY_BUDGET);
  });
});
