/**
 * ADR-149 (остаток, п. 2): сборка бюджета автовосстановления из слоёв.
 *
 * Контракт: **env > runtime (UI) > config.yaml > дефолт схемы** (ADR-023),
 * env-фиксация проверяется **по полю** — фиксация одной настройки не
 * блокирует остальные. Единая точка сборки — `resolveRecoveryBudgetFrom`
 * (boot-контур читает её один раз при старте, `GET /settings/recovery` —
 * на каждый запрос).
 */
import { describe, expect, it, vi } from 'vitest';
import { resolveRecoveryBudget, resolveRecoveryBudgetFrom } from './recovery-boot.js';

const DEFAULTS = { autoResume: true, maxAttempts: 3, windowMinutes: 10, maxRestarts: 3 };

describe('resolveRecoveryBudgetFrom: слои и приоритет (ADR-149)', () => {
  it('пустой вход → дефолты схемы', () => {
    expect(resolveRecoveryBudgetFrom({ env: {} })).toEqual(DEFAULTS);
  });

  it('config.yaml задаёт значения → они и применяются', () => {
    const budget = resolveRecoveryBudgetFrom({
      config: { recovery: { autoResume: false, maxAttempts: 5, crashLoop: { windowMinutes: 20, maxRestarts: 4 } } },
      env: {},
    });

    expect(budget).toEqual({ autoResume: false, maxAttempts: 5, windowMinutes: 20, maxRestarts: 4 });
  });

  it('runtime (UI) перекрывает config.yaml', () => {
    const budget = resolveRecoveryBudgetFrom({
      config: { recovery: { autoResume: true, maxAttempts: 5 } },
      runtime: { maxAttempts: 2 },
      env: {},
    });

    expect(budget.autoResume).toBe(true);
    expect(budget.maxAttempts).toBe(2);
  });

  it('env перекрывает и runtime, и config', () => {
    const budget = resolveRecoveryBudgetFrom({
      config: { recovery: { maxAttempts: 5 } },
      runtime: { maxAttempts: 2, autoResume: false },
      env: { SYNTH_RECOVERY_MAX_ATTEMPTS: '7', SYNTH_RECOVERY_AUTO_RESUME: 'true' },
    });

    expect(budget.maxAttempts).toBe(7);
    expect(budget.autoResume).toBe(true);
  });

  it('env-фиксация по полю: зафиксированный maxAttempts не блокирует runtime autoResume', () => {
    const budget = resolveRecoveryBudgetFrom({
      runtime: { autoResume: false, maxAttempts: 9 },
      env: { SYNTH_RECOVERY_MAX_ATTEMPTS: '4' },
    });

    expect(budget.maxAttempts).toBe(4); // env
    expect(budget.autoResume).toBe(false); // runtime
  });

  it('вложенный crashLoop собирается по полям из разных слоёв', () => {
    const budget = resolveRecoveryBudgetFrom({
      config: { recovery: { crashLoop: { windowMinutes: 30, maxRestarts: 5 } } },
      runtime: { crashLoop: { maxRestarts: 2 } },
      env: { SYNTH_RECOVERY_CRASH_LOOP_WINDOW_MINUTES: '1' },
    });

    expect(budget).toEqual({ autoResume: true, maxAttempts: 3, windowMinutes: 1, maxRestarts: 2 });
  });

  it('невалидный env (0, отрицательное, мусор) игнорируется — берётся следующий слой', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const budget = resolveRecoveryBudgetFrom({
        runtime: { maxAttempts: 2 },
        env: { SYNTH_RECOVERY_MAX_ATTEMPTS: '0' },
      });
      expect(budget.maxAttempts).toBe(2);

      const budget2 = resolveRecoveryBudgetFrom({
        env: { SYNTH_RECOVERY_MAX_ATTEMPTS: 'abc', SYNTH_RECOVERY_CRASH_LOOP_MAX_RESTARTS: '-1' },
      });
      expect(budget2.maxAttempts).toBe(DEFAULTS.maxAttempts);
      expect(budget2.maxRestarts).toBe(DEFAULTS.maxRestarts);
    } finally {
      warn.mockRestore();
    }
  });

  it('legacy-форма `resolveRecoveryBudget({recovery})` остаётся рабочим частным случаем', () => {
    expect(resolveRecoveryBudget({ recovery: { maxAttempts: 6 } })).toMatchObject({ maxAttempts: 6 });
  });
});
