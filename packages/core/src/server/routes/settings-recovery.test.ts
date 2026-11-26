/**
 * ADR-149 (остаток п.2): настройки секции `recovery` (бюджет
 * автовосстановления прерванных ходов) — `/api/v2/settings/recovery`.
 *
 * Контракт: приоритет env > runtime > config > default, env-фиксация по полю →
 * 409 `ENV_LOCKED` (ни одно поле не применяется), 400 на неизвестный ключ/
 * тип/границы, `restartRequired: true` (бюджет читается один раз в
 * boot-контуре), сброс runtime, аудит `scope:'recovery'`, guard'ы фабрики.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecurityAuditEntry } from '@itphx/synth-shared';
import { RuntimeSettingsStore } from '../../storage/runtime-settings.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import { createRecoverySettingsRoutes } from './settings-recovery.js';
import type { RecoverySettingsOptions } from './settings-recovery.js';

const requireAuth = async (_c: Context, next: Next) => { await next(); };

function createAudit(): SecurityAuditRepository & { entries: SecurityAuditEntry[] } {
  const entries: SecurityAuditEntry[] = [];
  return {
    entries,
    append: async (entry) => { entries.push(entry); },
    list: async () => [...entries].reverse(),
    clear: async () => { const n = entries.length; entries.length = 0; return n; },
  };
}

function createApp(options: {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  config?: { autoResume?: boolean; maxAttempts?: number; crashLoop?: { windowMinutes: number; maxRestarts: number } };
  audit?: SecurityAuditRepository;
  readGuard?: RecoverySettingsOptions['readGuard'];
  writeGuard?: RecoverySettingsOptions['writeGuard'];
}): { app: Hono; settingsStore: RuntimeSettingsStore } {
  const app = new Hono();
  const settingsStore = new RuntimeSettingsStore({ dataDir: options.dataDir });
  const env = options.env ?? {};
  app.route('/api/v2/settings', createRecoverySettingsRoutes(
    { requireAuth },
    {
      settingsStore,
      ...(options.config ? { config: options.config } : {}),
      env,
      ...(options.audit ? { securityAudit: options.audit } : {}),
    },
    {
      ...(options.readGuard ? { readGuard: options.readGuard } : {}),
      ...(options.writeGuard ? { writeGuard: options.writeGuard } : {}),
    },
  ));
  return { app, settingsStore };
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function put(app: Hono, body: unknown): Promise<Response> {
  return app.request('/api/v2/settings/recovery', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('createRecoverySettingsRoutes', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-recovery-settings-'));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('GET: дефолты схемы, saved=null, restartRequired=true', async () => {
    const { app } = createApp({ dataDir });
    expect(await json(await app.request('/api/v2/settings/recovery'))).toEqual({
      autoResume: true,
      maxAttempts: 3,
      crashLoop: { windowMinutes: 10, maxRestarts: 3 },
      saved: null,
      defaults: {
        autoResume: true,
        maxAttempts: 3,
        crashLoop: { windowMinutes: 10, maxRestarts: 3 },
      },
      source: 'default',
      sources: {
        autoResume: 'default',
        maxAttempts: 'default',
        'crashLoop.windowMinutes': 'default',
        'crashLoop.maxRestarts': 'default',
      },
      envLocked: false,
      envLockedFields: [],
      restartRequired: true,
    });
  });

  it('PUT — частичный патч: незаданные поля сохраняются', async () => {
    const { app, settingsStore } = createApp({ dataDir });
    const view = await json(await put(app, { maxAttempts: 5 }));
    expect(view).toMatchObject({
      autoResume: true,
      maxAttempts: 5,
      crashLoop: { windowMinutes: 10, maxRestarts: 3 },
      saved: { maxAttempts: 5 },
      source: 'runtime',
      restartRequired: true,
    });
    expect((view.sources as Record<string, string>).maxAttempts).toBe('runtime');
    expect((view.sources as Record<string, string>).autoResume).toBe('default');

    const second = await json(await put(app, { autoResume: false }));
    expect(second).toMatchObject({
      autoResume: false,
      maxAttempts: 5,
      saved: { maxAttempts: 5, autoResume: false },
    });
    expect(await settingsStore.getRecovery()).toEqual({ maxAttempts: 5, autoResume: false });
  });

  it('PUT вложенного crashLoop — мёрж по полям (патч не сбрасывает соседнее)', async () => {
    const { app, settingsStore } = createApp({ dataDir });
    const first = await json(await put(app, { crashLoop: { windowMinutes: 2 } }));
    expect(first).toMatchObject({
      crashLoop: { windowMinutes: 2, maxRestarts: 3 },
      saved: { crashLoop: { windowMinutes: 2 } },
    });
    expect((first.sources as Record<string, string>)['crashLoop.windowMinutes']).toBe('runtime');

    const second = await json(await put(app, { crashLoop: { maxRestarts: 7 } }));
    expect(second).toMatchObject({
      crashLoop: { windowMinutes: 2, maxRestarts: 7 },
      saved: { crashLoop: { windowMinutes: 2, maxRestarts: 7 } },
    });
    expect(await settingsStore.getRecovery()).toEqual({
      crashLoop: { windowMinutes: 2, maxRestarts: 7 },
    });
  });

  it('400: неизвестный ключ / тип / границы / пустое тело', async () => {
    const { app, settingsStore } = createApp({ dataDir });
    const bodies: unknown[] = [
      { maxAttemps: 3 },
      { crashLoop: { window: 3 } },
      { autoResume: 'true' },
      { maxAttempts: 0 },
      { maxAttempts: 1.5 },
      { crashLoop: { windowMinutes: 0 } },
      { crashLoop: { maxRestarts: -1 } },
      { crashLoop: [] },
      { crashLoop: 5 },
      { crashLoop: {} },
      {},
      [],
    ];
    for (const body of bodies) {
      const res = await put(app, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await json(res)).error).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    // Ни один отклонённый патч не записан.
    expect(await settingsStore.getRecovery()).toEqual({});
  });

  it('409 ENV_LOCKED: зафиксированное поле не применилось, остальные поля запроса тоже', async () => {
    const { app, settingsStore } = createApp({
      dataDir,
      env: { SYNTH_RECOVERY_MAX_ATTEMPTS: '4' },
    });
    const before = await json(await app.request('/api/v2/settings/recovery'));
    expect(before).toMatchObject({
      maxAttempts: 4,
      source: 'env',
      envLocked: true,
      envLockedFields: ['maxAttempts'],
    });

    const res = await put(app, { maxAttempts: 9, autoResume: false });
    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body).toMatchObject({
      error: { code: 'ENV_LOCKED', fields: ['maxAttempts'] },
    });
    // Ни одно поле запроса не применилось (в т.ч. не зафиксированный autoResume).
    expect(await settingsStore.getRecovery()).toEqual({});
  });

  it('env-фиксация по полю: зафиксированный maxAttempts не блокирует autoResume', async () => {
    const { app } = createApp({ dataDir, env: { SYNTH_RECOVERY_MAX_ATTEMPTS: '4' } });
    const res = await put(app, { autoResume: false, crashLoop: { maxRestarts: 2 } });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      autoResume: false,
      maxAttempts: 4,
      crashLoop: { windowMinutes: 10, maxRestarts: 2 },
      envLockedFields: ['maxAttempts'],
    });
  });

  it('DELETE сбрасывает runtime всех полей к config/default', async () => {
    const { app } = createApp({ dataDir, config: { maxAttempts: 6 } });
    await put(app, { maxAttempts: 9, crashLoop: { windowMinutes: 1 } });

    const reset = await json(await app.request('/api/v2/settings/recovery', { method: 'DELETE' }));
    expect(reset).toMatchObject({
      autoResume: true,
      // config.yaml сохраняется (это не runtime): сброс возвращает к нему.
      maxAttempts: 6,
      crashLoop: { windowMinutes: 10, maxRestarts: 3 },
      saved: null,
      source: 'config',
      defaults: { autoResume: true, maxAttempts: 6 },
    });
  });

  it('аудит изменений — scope recovery, update с before/after, затем reset', async () => {
    const audit = createAudit();
    const { app } = createApp({ dataDir, audit });
    await put(app, { maxAttempts: 2 });
    expect(audit.entries.at(-1)).toMatchObject({
      scope: 'recovery',
      action: 'update',
      before: { autoResume: true, maxAttempts: 3, crashLoop: { windowMinutes: 10, maxRestarts: 3 } },
      after: { autoResume: true, maxAttempts: 2, crashLoop: { windowMinutes: 10, maxRestarts: 3 } },
    });
    await app.request('/api/v2/settings/recovery', { method: 'DELETE' });
    expect(audit.entries.at(-1)).toMatchObject({
      scope: 'recovery',
      action: 'reset',
      after: null,
    });
  });

  it('config-слой: значение из config.yaml отдаётся с source:"config"', async () => {
    const { app } = createApp({
      dataDir,
      config: { autoResume: false, crashLoop: { windowMinutes: 30, maxRestarts: 1 } },
    });
    const view = await json(await app.request('/api/v2/settings/recovery'));
    expect(view).toMatchObject({
      autoResume: false,
      crashLoop: { windowMinutes: 30, maxRestarts: 1 },
      source: 'config',
      defaults: { autoResume: false, crashLoop: { windowMinutes: 30, maxRestarts: 1 } },
    });
    expect((view.sources as Record<string, string>).maxAttempts).toBe('default');
  });

  it('guard\'ы фабрики: подменённые readGuard/writeGuard применяются', async () => {
    const deny = async (c: Context) => c.json({ error: { code: 'FORBIDDEN' } }, 403);
    const { app } = createApp({ dataDir, readGuard: deny, writeGuard: deny });

    expect((await app.request('/api/v2/settings/recovery')).status).toBe(403);
    expect((await put(app, { maxAttempts: 2 })).status).toBe(403);
    expect((await app.request('/api/v2/settings/recovery', { method: 'DELETE' })).status).toBe(403);
  });
});
