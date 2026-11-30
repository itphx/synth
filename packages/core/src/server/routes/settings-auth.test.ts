/**
 * Время жизни cookie-сессии — `/api/v2/settings/auth`.
 *
 * Контракт: приоритет env > runtime > config > default(1440 мин), env-lock →
 * `409 ENV_LOCKED` с `fields`, `restartRequired:false`, сброс, живое применение
 * (геттер cookie-сеттера читает новое значение сразу), аудит `scope:'auth'`,
 * границы 1…525600 (0/отрицательное/дробное → `400`).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecurityAuditEntry } from '@itphx/synth-shared';
import { DEFAULT_SESSION_MAX_AGE_MINUTES } from '@itphx/synth-shared/config';
import {
  RuntimeSettingsStore,
  createLiveSessionMaxAge,
  SESSION_MAX_AGE_MINUTES_ENV,
  type LiveSessionMaxAge,
} from '../../storage/runtime-settings.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import { createAuthSessionSettingsRoutes } from './settings-auth.js';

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

interface AppOptions {
  dataDir: string;
  config?: number;
  env?: NodeJS.ProcessEnv;
  audit?: SecurityAuditRepository;
}

function createApp(options: AppOptions): {
  app: Hono;
  live: LiveSessionMaxAge;
  settingsStore: RuntimeSettingsStore;
} {
  const app = new Hono();
  const settingsStore = new RuntimeSettingsStore({ dataDir: options.dataDir });
  const live = createLiveSessionMaxAge({ config: options.config, env: options.env ?? {} });
  app.route('/api/v2/settings', createAuthSessionSettingsRoutes(
    { requireAuth },
    {
      settingsStore,
      config: options.config,
      live,
      env: options.env ?? {},
      ...(options.audit ? { securityAudit: options.audit } : {}),
    },
  ));
  return { app, live, settingsStore };
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

const PUT_HEADERS = { 'Content-Type': 'application/json' };

describe('createAuthSessionSettingsRoutes', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-auth-session-'));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('GET: default 1440; config применяется; PUT — runtime', async () => {
    const { app: defaultApp } = createApp({ dataDir });
    const defaults = await json(await defaultApp.request('/api/v2/settings/auth'));
    expect(defaults).toMatchObject({
      sessionMaxAgeMinutes: DEFAULT_SESSION_MAX_AGE_MINUTES,
      saved: null,
      defaults: DEFAULT_SESSION_MAX_AGE_MINUTES,
      source: 'default',
      envLocked: false,
      restartRequired: false,
    });

    const { app, live } = createApp({ dataDir, config: 60 });
    const get = await json(await app.request('/api/v2/settings/auth'));
    expect(get).toMatchObject({
      sessionMaxAgeMinutes: 60,
      saved: null,
      defaults: 60,
      source: 'config',
    });

    const put = await json(await app.request('/api/v2/settings/auth', {
      method: 'PUT',
      headers: PUT_HEADERS,
      body: JSON.stringify({ sessionMaxAgeMinutes: 120 }),
    }));
    expect(put).toMatchObject({ sessionMaxAgeMinutes: 120, saved: 120, source: 'runtime' });
    // Живое состояние применилось сразу — геттер cookie-сеттера увидит новый TTL.
    expect(live.getMinutes()).toBe(120);
    expect(live.getSeconds()).toBe(120 * 60);
  });

  it('config, равный дефолту (1440), отдаётся как source:"default"', async () => {
    const { app } = createApp({ dataDir, config: DEFAULT_SESSION_MAX_AGE_MINUTES });
    const view = await json(await app.request('/api/v2/settings/auth'));
    expect(view).toMatchObject({
      sessionMaxAgeMinutes: DEFAULT_SESSION_MAX_AGE_MINUTES,
      source: 'default',
      envLocked: false,
    });
  });

  it('env фиксирует значение: GET source:"env", PUT другого значения → 409 ENV_LOCKED с fields', async () => {
    const env = { [SESSION_MAX_AGE_MINUTES_ENV]: '30' };
    const audit = createAudit();
    const { app, live } = createApp({ dataDir, config: 60, env, audit });

    const get = await json(await app.request('/api/v2/settings/auth'));
    expect(get).toMatchObject({ sessionMaxAgeMinutes: 30, source: 'env', envLocked: true });

    const conflict = await app.request('/api/v2/settings/auth', {
      method: 'PUT',
      headers: PUT_HEADERS,
      body: JSON.stringify({ sessionMaxAgeMinutes: 90 }),
    });
    expect(conflict.status).toBe(409);
    const body = await json(conflict);
    expect(body).toMatchObject({
      error: { code: 'ENV_LOCKED', fields: ['sessionMaxAgeMinutes'] },
    });
    // Runtime не записан, живое значение — env.
    expect(live.getMinutes()).toBe(30);
    expect(audit.entries).toHaveLength(0);

    // Значение, равное env, не конфликтует (эхо от UI не роняет запрос).
    const same = await app.request('/api/v2/settings/auth', {
      method: 'PUT',
      headers: PUT_HEADERS,
      body: JSON.stringify({ sessionMaxAgeMinutes: 30 }),
    });
    expect(same.status).toBe(200);
  });

  it('PK: 0, отрицательное, дробное, строка, отсутствие поля → 400 VALIDATION_ERROR', async () => {
    const { app } = createApp({ dataDir });
    for (const body of [
      { sessionMaxAgeMinutes: 0 },
      { sessionMaxAgeMinutes: -5 },
      { sessionMaxAgeMinutes: 1.5 },
      { sessionMaxAgeMinutes: 525601 },
      { sessionMaxAgeMinutes: '60' },
      {},
    ]) {
      const res = await app.request('/api/v2/settings/auth', {
        method: 'PUT',
        headers: PUT_HEADERS,
        body: JSON.stringify(body),
      });
      expect(res.status, `тело ${JSON.stringify(body)}`).toBe(400);
      const payload = await json(res);
      expect((payload.error as { code?: string }).code).toBe('VALIDATION_ERROR');
    }
  });

  it('границы 1 и 525600 принимаются', async () => {
    const { app, live } = createApp({ dataDir });
    for (const value of [1, 525600]) {
      const res = await app.request('/api/v2/settings/auth', {
        method: 'PUT',
        headers: PUT_HEADERS,
        body: JSON.stringify({ sessionMaxAgeMinutes: value }),
      });
      expect(res.status).toBe(200);
      expect(live.getMinutes()).toBe(value);
    }
  });

  it('DELETE возвращает к config/default и снимает живое значение', async () => {
    const { app, live } = createApp({ dataDir, config: 60 });
    await app.request('/api/v2/settings/auth', {
      method: 'PUT',
      headers: PUT_HEADERS,
      body: JSON.stringify({ sessionMaxAgeMinutes: 300 }),
    });
    expect(live.getMinutes()).toBe(300);

    const res = await json(await app.request('/api/v2/settings/auth', { method: 'DELETE' }));
    expect(res).toMatchObject({ sessionMaxAgeMinutes: 60, saved: null, source: 'config' });
    expect(live.getMinutes()).toBe(60);
  });

  it('аудит: update/reset со scope:"auth" и TTL до/после (без лишних полей)', async () => {
    const audit = createAudit();
    const { app } = createApp({ dataDir, config: 60, audit });

    await app.request('/api/v2/settings/auth', {
      method: 'PUT',
      headers: PUT_HEADERS,
      body: JSON.stringify({ sessionMaxAgeMinutes: 120 }),
    });
    await app.request('/api/v2/settings/auth', { method: 'DELETE' });

    expect(audit.entries).toHaveLength(2);
    const [update, reset] = audit.entries;
    expect(update).toMatchObject({
      scope: 'auth',
      action: 'update',
      source: 'runtime',
      actor: 'local',
      before: 60,
      after: 120,
    });
    expect(reset).toMatchObject({
      scope: 'auth',
      action: 'reset',
      before: 120,
      after: null,
    });
  });

  it('значение переживает пересоздание приложения (runtime в хранилище)', async () => {
    const first = createApp({ dataDir });
    await first.app.request('/api/v2/settings/auth', {
      method: 'PUT',
      headers: PUT_HEADERS,
      body: JSON.stringify({ sessionMaxAgeMinutes: 45 }),
    });

    // Новый инстанс читает секцию из того же каталога данных.
    const fresh = new RuntimeSettingsStore({ dataDir });
    expect(await fresh.getAuth()).toEqual({ sessionMaxAgeMinutes: 45 });
  });
});
