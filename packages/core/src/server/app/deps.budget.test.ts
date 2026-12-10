/**
 * ADR-157: проводка шва принуждения бюджета в standalone-сборке (`deps.ts`).
 *
 * Проверяется именно **проводка** (а не расчёт — он в `budgets/evaluator.test.ts`):
 *   • `deps.budgetAdmission(sessionId)` возвращает `BudgetExhaustedError` с
 *     `details`, когда hard-лимит владельца исчерпан по роллапам;
 *   • `metadata.resumed === true` (восстановление/ретрай принятого хода) —
 *     мимо лимита: иначе останутся незакрытые `tool_call_id` (ADR-155);
 *   • владелец с ролью `ADMIN` (профиль инстанса) — мимо лимита (bypass-роли);
 *   • локальный владелец standalone (`local`) — `ADMIN` (инвариант 19);
 *   • `deps.budgetService` — тот же оценщик, что у шва (расход за период).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, ProfileData } from '@itphx/synth-shared';
import { createStandaloneDeps, createStandaloneStorage } from './deps.js';
import type { StandaloneConfig } from '../app.js';
import { BudgetExhaustedError } from '../../budgets/types.js';

const ACCESSORS = {
  getActiveRemoteProviderNames: () => new Set<string>(),
  isBlockLocalProviders: () => false,
};

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'synth-core-deps-budget-'));
  dirs.push(dir);
  return dir;
}

function config(dataDir: string): StandaloneConfig {
  return { port: 0, dataDir, apiKey: 'test-key', storageBackend: 'memory' };
}

function profile(id: string, roles: string[]): ProfileData {
  const now = new Date().toISOString();
  return {
    id,
    username: id,
    roles,
    teamRoles: [],
    isActive: true,
    preferences: {},
    notes: '',
    interviewCompleted: false,
    displayName: id,
    createdAt: now,
    updatedAt: now,
  };
}

/** Сообщение восстановления хода (`metadata.resumed` — bypass). */
function resumedMessage(): Message {
  return {
    id: 'm-resumed',
    role: 'user',
    content: 'продолжай',
    createdAt: new Date().toISOString(),
    disabled: false,
    pinned: false,
    hidden: false,
    metadata: { resumed: true },
  } as unknown as Message;
}

describe('standalone deps: шов принуждения бюджета', () => {
  it('hard-лимит исчерпан → отказ с details; resumed и ADMIN проходят', async () => {
    const dataDir = await makeDir();
    const cfg = config(dataDir);
    const storage = await createStandaloneStorage(cfg);
    const today = new Date().toISOString().slice(0, 10);
    // Правило владельца: 10 USD в сутки, hard.
    await storage.settings.setBudgets({
      users: { u1: { period: 'day', cost: { amount: 10, currency: 'USD' }, mode: 'hard' } },
    });
    // Роллап аналитики: владелец уже потратил 12 USD.
    await storage.analyticsRollups.set({
      family: 'usage',
      day: today,
      dimensions: { user: 'u1' },
      measures: {},
      costByCurrency: { USD: 12 },
    });
    await storage.profiles.saveProfile(profile('admin1', ['ADMIN']));

    const deps = await createStandaloneDeps(cfg, ACCESSORS, storage);
    try {
      const session = await deps.sessionManager.createSession({ title: 'B', userId: 'u1' });
      const rejection = deps.budgetAdmission
        ? await deps.budgetAdmission(session.id)
        : null;

      expect(rejection).toBeInstanceOf(BudgetExhaustedError);
      expect((rejection as BudgetExhaustedError).details).toEqual({
        scope: 'user',
        period: 'day',
        limit: 10,
        used: 12,
        currency: 'USD',
      });

      // Восстановление/ретрай принятого хода — не новый запрос человека.
      expect(await deps.budgetAdmission!(session.id, resumedMessage())).toBeNull();

      // Владелец с ролью ADMIN — bypass-роль правила по умолчанию.
      const adminSession = await deps.sessionManager.createSession({ title: 'A', userId: 'admin1' });
      expect(await deps.budgetAdmission!(adminSession.id)).toBeNull();

      // Расход за период читается тем же оценщиком (`/settings/budgets/usage`).
      const usage = await deps.budgetService!.describeUsage({ userId: 'u1' });
      expect(usage.user).toMatchObject({ costByCurrency: { USD: 12 }, exceeded: 'hard' });
    } finally {
      deps.stopEphemeralSweeper();
      deps.stopEventJournalPruner();
      deps.stopWebhookDeliveryPruner();
    }
  });

  it('локальный владелец `local` — ADMIN: hard-лимит на `local` не блокирует', async () => {
    const dataDir = await makeDir();
    const cfg = config(dataDir);
    const storage = await createStandaloneStorage(cfg);
    const today = new Date().toISOString().slice(0, 10);
    await storage.settings.setBudgets({
      users: { local: { period: 'day', cost: { amount: 1, currency: 'USD' }, mode: 'hard' } },
    });
    await storage.analyticsRollups.set({
      family: 'usage',
      day: today,
      dimensions: { user: 'local' },
      measures: {},
      costByCurrency: { USD: 100 },
    });

    const deps = await createStandaloneDeps(cfg, ACCESSORS, storage);
    try {
      const session = await deps.sessionManager.createSession({ title: 'L', userId: 'local' });
      expect(await deps.budgetAdmission!(session.id)).toBeNull();
    } finally {
      deps.stopEphemeralSweeper();
      deps.stopEventJournalPruner();
      deps.stopWebhookDeliveryPruner();
    }
  });

  it('лимитов нет → шов ничего не запрещает (прежнее поведение)', async () => {
    const dataDir = await makeDir();
    const cfg = config(dataDir);
    const storage = await createStandaloneStorage(cfg);

    const deps = await createStandaloneDeps(cfg, ACCESSORS, storage);
    try {
      const session = await deps.sessionManager.createSession({ title: 'N', userId: 'u2' });
      expect(await deps.budgetAdmission!(session.id)).toBeNull();
      // Расход без правил: области без лимитов, деградации нет.
      const usage = await deps.budgetService!.describeUsage({ userId: 'u2' });
      expect(usage.degraded).toBeUndefined();
    } finally {
      deps.stopEphemeralSweeper();
      deps.stopEventJournalPruner();
      deps.stopWebhookDeliveryPruner();
    }
  });
});
