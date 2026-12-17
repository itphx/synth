/**
 * Лимиты проектных инструкций (`instructions`) —
 * `/api/v2/settings/instructions`.
 *
 * Контракт: приоритет runtime > config > default (60000/20000), частичный PUT
 * (merge), 400 на невалидные значения/неизвестные ключи, `restartRequired:false`,
 * сброс, немедленное применение (live-состояние), аудит `scope:'instructions'`
 * и guard'ы.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecurityAuditEntry } from '@itphx/synth-shared';
import {
  RuntimeSettingsStore,
  createLiveInstructionsLimits,
  type LiveInstructionsLimits,
} from '../../storage/runtime-settings.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import {
  createInstructionsSettingsRoutes,
  type InstructionsSettingsView,
} from './settings-instructions.js';

const requireAuth = async (_c: Context, next: Next) => { await next(); };
const deny = async (c: Context) => c.json({ error: { code: 'FORBIDDEN', message: 'deny' } }, 403);

/** Аудит в памяти: пишем записи, читаем для проверки scope/action. */
function createAudit(): SecurityAuditRepository & { entries: SecurityAuditEntry[] } {
  const entries: SecurityAuditEntry[] = [];
  return {
    entries,
    append: async (entry) => {
      entries.push(entry);
    },
    list: async () => [...entries].reverse(),
    clear: async () => {
      const count = entries.length;
      entries.length = 0;
      return count;
    },
  };
}

interface AppOptions {
  dataDir: string;
  config?: { maxChars?: number; lazyMaxChars?: number; totalMaxChars?: number };
  audit?: SecurityAuditRepository;
  writeGuard?: (c: Context, next: Next) => Promise<Response | void>;
  readGuard?: (c: Context, next: Next) => Promise<Response | void>;
}

function createApp(options: AppOptions): {
  app: Hono;
  live: LiveInstructionsLimits;
  settingsStore: RuntimeSettingsStore;
} {
  const app = new Hono();
  const settingsStore = new RuntimeSettingsStore({ dataDir: options.dataDir });
  const live = createLiveInstructionsLimits({ config: options.config });
  app.route('/api/v2/settings', createInstructionsSettingsRoutes(
    { requireAuth },
    {
      settingsStore,
      config: options.config,
      live,
      ...(options.audit ? { securityAudit: options.audit } : {}),
    },
    {
      ...(options.readGuard ? { readGuard: options.readGuard as never } : {}),
      ...(options.writeGuard ? { writeGuard: options.writeGuard as never } : {}),
    },
  ));
  return { app, live, settingsStore };
}

/** Тело ответа-ошибки (400): `{error:{code,message}}`. */
interface ApiErrorBody {
  error: { code: string; message: string };
}

async function json<T = InstructionsSettingsView>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function put(app: Hono, body: unknown): Promise<Response> {
  return app.request('/api/v2/settings/instructions', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('createInstructionsSettingsRoutes', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-instructions-settings-'));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('GET: дефолты схемы, источник default, без runtime', async () => {
    const { app } = createApp({ dataDir });
    const body = await json(await app.request('/api/v2/settings/instructions'));
    expect(body).toEqual({
      limits: { maxChars: 10_000, lazyMaxChars: 3_000, totalMaxChars: 524_288 },
      saved: null,
      defaults: { maxChars: 10_000, lazyMaxChars: 3_000, totalMaxChars: 524_288 },
      source: 'default',
      restartRequired: false,
    });
  });

  it('config.yaml как база: источник config, defaults = config', async () => {
    const { app } = createApp({ dataDir, config: { maxChars: 80_000 } });
    const body = await json(await app.request('/api/v2/settings/instructions'));
    expect(body.limits).toEqual({ maxChars: 80_000, lazyMaxChars: 3_000, totalMaxChars: 524_288 });
    expect(body.defaults).toEqual({ maxChars: 80_000, lazyMaxChars: 3_000, totalMaxChars: 524_288 });
    expect(body.source).toBe('config');
  });

  it('PUT: частичный патч мёржится поверх базы и применяется сразу (live)', async () => {
    const { app, live } = createApp({ dataDir, config: { maxChars: 80_000 } });
    const res = await put(app, { limits: { lazyMaxChars: 40_000 } });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.limits).toEqual({ maxChars: 80_000, lazyMaxChars: 40_000, totalMaxChars: 524_288 });
    expect(body.saved).toEqual({ lazyMaxChars: 40_000 });
    expect(body.source).toBe('runtime');
    // Live-состояние обновилось — следующий ход видит лимит.
    expect(live.getLimits()).toEqual({ maxChars: 80_000, lazyMaxChars: 40_000, totalMaxChars: 524_288 });
  });

  it('PUT: повторный патч мёржится с сохранённым runtime-значением', async () => {
    const { app } = createApp({ dataDir });
    await put(app, { limits: { maxChars: 70_000 } });
    const body = await json(await put(app, { limits: { lazyMaxChars: 30_000 } }));
    expect(body.limits).toEqual({ maxChars: 70_000, lazyMaxChars: 30_000, totalMaxChars: 524_288 });
    expect(body.saved).toEqual({ maxChars: 70_000, lazyMaxChars: 30_000 });
  });

  it('PUT: невалидные значения и неизвестные ключи → 400 VALIDATION_ERROR', async () => {
    const { app, settingsStore } = createApp({ dataDir });

    for (const limits of [
      { maxChars: 999 },
      { maxChars: 500_001 },
      { lazyMaxChars: 999 },
      { lazyMaxChars: 200_001 },
      { maxChars: 1.5 },
      { maxChars: '60000' },
      { unknown: 1 },
      null,
      [],
    ]) {
      const res = await put(app, { limits });
      expect(res.status, JSON.stringify(limits)).toBe(400);
      const body = await json<ApiErrorBody>(res);
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(typeof body.error.message).toBe('string');
    }
    // Ничего не сохранено.
    expect(await settingsStore.getInstructionsLimits()).toBeUndefined();
  });

  it('PUT: границы включительно (1000..500000 / 1000..200000)', async () => {
    const { app } = createApp({ dataDir });
    const res = await put(app, { limits: { maxChars: 500_000, lazyMaxChars: 200_000, totalMaxChars: 524_288 } });
    expect(res.status).toBe(200);
    expect((await json(res)).limits).toEqual({ maxChars: 500_000, lazyMaxChars: 200_000, totalMaxChars: 524_288 });
  });

  it('DELETE: сброс runtime к config/default, live очищается', async () => {
    const { app, live, settingsStore } = createApp({ dataDir, config: { maxChars: 80_000 } });
    await put(app, { limits: { maxChars: 70_000, lazyMaxChars: 25_000 } });

    const res = await app.request('/api/v2/settings/instructions', { method: 'DELETE' });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      limits: { maxChars: 80_000, lazyMaxChars: 3_000, totalMaxChars: 524_288 },
      saved: null,
      defaults: { maxChars: 80_000, lazyMaxChars: 3_000, totalMaxChars: 524_288 },
      source: 'config',
      restartRequired: false,
    });
    expect(await settingsStore.getInstructionsLimits()).toBeUndefined();
    expect(live.getRuntime()).toBeUndefined();
    expect(live.getLimits()).toEqual({ maxChars: 80_000, lazyMaxChars: 3_000, totalMaxChars: 524_288 });
  });

  it('аудит: scope instructions, action update/reset', async () => {
    const audit = createAudit();
    const { app } = createApp({ dataDir, audit });
    await put(app, { limits: { lazyMaxChars: 30_000 } });
    await app.request('/api/v2/settings/instructions', { method: 'DELETE' });

    expect(audit.entries).toHaveLength(2);
    expect(audit.entries[0]).toMatchObject({
      scope: 'instructions',
      action: 'update',
      before: { maxChars: 10_000, lazyMaxChars: 3_000, totalMaxChars: 524_288 },
      after: { maxChars: 10_000, lazyMaxChars: 30_000, totalMaxChars: 524_288 },
    });
    expect(audit.entries[1]).toMatchObject({
      scope: 'instructions',
      action: 'reset',
      before: { maxChars: 10_000, lazyMaxChars: 30_000, totalMaxChars: 524_288 },
      after: null,
    });
  });

  it("guard'ы: чтение и запись разделены", async () => {
    const { app } = createApp({ dataDir, readGuard: deny, writeGuard: deny });
    expect((await app.request('/api/v2/settings/instructions')).status).toBe(403);
    expect((await put(app, { limits: { maxChars: 70_000 } })).status).toBe(403);
    expect((await app.request('/api/v2/settings/instructions', { method: 'DELETE' })).status).toBe(403);
  });
});
