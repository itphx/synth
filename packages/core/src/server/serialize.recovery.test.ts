// ADR-149 (остаток, п. 1): DTO отдаёт состояние бюджета автовосстановления.
//
// Смысл проверок: UI решает, показывать ли кнопку «Повторить восстановление»,
// по двум полям `status` — `recovery` (durable счётчик попыток) и
// `recovery_exhausted` (единственный источник истины — `evaluateRecovery`).
// История для этого не читается (инвариант 27/ADR-148), а отсутствие бюджета в
// opts деградирует к `false` — аддитивно для сайтов, которые его не передают.
import { afterEach, describe, expect, it } from 'vitest';
import {
  SUMMARY_SERIALIZE_OPTS,
  serializeSession,
  setSummaryRecoveryBudget,
} from './serialize.js';
import type { Session } from '@itphx/synth-shared';

const BUDGET = { autoResume: true, maxAttempts: 3, windowMinutes: 10, maxRestarts: 3 };

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    title: 'Сессия',
    projectId: 'p1',
    ownerId: 'u1',
    userId: 'u1',
    mode: 'act',
    planApproved: false,
    agentRole: 'leader',
    settings: { provider: 'p', model: 'm' },
    status: {},
    messages: [],
    pendingMessages: [],
    checkpoints: [],
    stickyNotes: [],
    references: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as unknown as Session;
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

describe('serializeSession: status.recovery / recovery_exhausted (ADR-149)', () => {
  it('попыток не было → recovery: null, exhausted: false', () => {
    const dto = serializeSession(makeSession(), { recoveryBudget: BUDGET });

    expect(dto.status.recovery).toBeNull();
    expect(dto.status.recovery_exhausted).toBe(false);
  });

  it('состояние есть → отдаётся снимок (attempts/attempts_at/last_at)', () => {
    const at = minutesAgo(1);
    const dto = serializeSession(
      makeSession({ status: { recovery: { attempts: 1, attemptsAt: [at], lastAt: at } } }),
      { recoveryBudget: BUDGET },
    );

    expect(dto.status.recovery).toEqual({ attempts: 1, attempts_at: [at], last_at: at });
    expect(dto.status.recovery_exhausted).toBe(false);
  });

  it('attempts >= maxAttempts → exhausted: true', () => {
    const dto = serializeSession(
      makeSession({ status: { recovery: { attempts: 3, attemptsAt: [minutesAgo(1)] } } }),
      { recoveryBudget: BUDGET },
    );

    expect(dto.status.recovery_exhausted).toBe(true);
  });

  it('crash-loop в окне (меток в окне >= maxRestarts) → exhausted: true', () => {
    const dto = serializeSession(
      makeSession({
        status: {
          recovery: { attempts: 2, attemptsAt: [minutesAgo(1), minutesAgo(2), minutesAgo(3)] },
        },
      }),
      { recoveryBudget: BUDGET },
    );

    expect(dto.status.recovery_exhausted).toBe(true);
  });

  it('метки старше окна crash-loop не считаются', () => {
    const dto = serializeSession(
      makeSession({
        status: {
          recovery: { attempts: 2, attemptsAt: [minutesAgo(60), minutesAgo(70), minutesAgo(80)] },
        },
      }),
      { recoveryBudget: BUDGET },
    );

    expect(dto.status.recovery_exhausted).toBe(false);
  });

  it('автовосстановление выключено бюджетом → exhausted: true', () => {
    const dto = serializeSession(
      makeSession({ status: { recovery: { attempts: 0, attemptsAt: [] } } }),
      { recoveryBudget: { ...BUDGET, autoResume: false } },
    );

    expect(dto.status.recovery_exhausted).toBe(true);
  });


  it('сводка события (`SUMMARY_SERIALIZE_OPTS`) берёт бюджет процесса → exhausted: true', () => {
    // Находка при приёмке: `session.updated` сериализуется сводкой из мест без
    // доступа к deps; без бюджета процесса событие летело с `false` и UI терял
    // плашку «Повторить восстановление» после любого события.
    setSummaryRecoveryBudget({ autoResume: true, maxAttempts: 1, windowMinutes: 10, maxRestarts: 3 });
    try {
      const dto = serializeSession(
        makeSession({ status: { recovery: { attempts: 1, attemptsAt: [minutesAgo(1)] } } }),
        SUMMARY_SERIALIZE_OPTS,
      );

      expect(dto.status.recovery_exhausted).toBe(true);
      expect(dto.messages).toBeUndefined(); // сводка осталась сводкой
    } finally {
      setSummaryRecoveryBudget(undefined);
    }
  });

  afterEach(() => {
    setSummaryRecoveryBudget(undefined);
  });

  it('бюджет не передан сайтом → recovery отдаётся, exhausted: false (аддитивно)', () => {
    // Метка времени — **одна** на кейс: два вызова `minutesAgo(1)` расходятся
    // на миллисекунды, и `toEqual` по ISO-строке падал раз в N прогонов
    // (флейк по часам, не по логике сериализации).
    const attemptsAt = minutesAgo(1);
    const dto = serializeSession(
      makeSession({ status: { recovery: { attempts: 9, attemptsAt: [attemptsAt] } } }),
    );

    expect(dto.status.recovery).toEqual({
      attempts: 9,
      attempts_at: [attemptsAt],
      last_at: null,
    });
    expect(dto.status.recovery_exhausted).toBe(false);
  });
});
