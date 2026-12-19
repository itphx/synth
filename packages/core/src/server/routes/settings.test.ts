import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSettingsRoutes } from './settings.js';
import { RuntimeSettingsStore, mergeLlmGatewayConfig, mergeSecurityConfig } from '../../storage/runtime-settings.js';
import type { LlmGatewayRuntimeSettings, SecurityRuntimeSettings } from '../../storage/runtime-settings.js';
import { DEFAULT_AGENT_ID } from '../../engine/agents/index.js';
import type { AuthKit } from '../../auth/local.js';
import type { LLMGatewayConfig } from '@itphx/synth-shared';
import { defaultConfig, resolveExecutionConfig } from '@itphx/synth-shared/config';
import type { ResolvedExecutionConfig } from '@itphx/synth-shared';
import { MemorySecurityAuditRepository } from '../../storage/memory/index.js';

/**
 * Форма JSON-ответов `/api/v2/settings/*`, которую читают проверки этого файла.
 *
 * Поля, к которым тест обращается по цепочке (`body.security.protectedPaths.enabled`),
 * описаны явно; остальные значения остаются `unknown` и проверяются через
 * `toEqual`/`toBe`. `any` не используется (`@typescript-eslint/no-explicit-any`),
 * тело ответа приводится к типу от `unknown` (`await res.json()`).
 */
interface SettingsBody {
  [key: string]: unknown;
  error: { code: string; message: string; fields: string[] };
  security: {
    protectedPaths: { enabled: boolean };
    askTimeoutMs: number;
    promptInjection: { enabled: boolean; mode: string; wrapContent: boolean };
  };
  defaults: {
    enabled: boolean;
    provider: string;
    escalationProvider: string;
    escalationModel: string;
    confidenceThreshold: number;
    journalRetentionDays: number;
    ephemeralTtl: string;
    rateLimit: unknown;
  };
  events: { enabled: boolean; defaultMode: string };
  decision: { enabled: boolean; provider: string; escalationProvider: string; escalationModel: string };
  effective: {
    disabledProfiles: unknown;
    profiles: { base: { class: string }; browser: { class: string }; [name: string]: { class: string } };
  };
  policy: { mode: string; list: string[] };
  profileOrigins: { base: unknown; legacy: unknown; p1: unknown };
  running: { defaultProfile: string; profiles: Record<string, unknown> };
  saved: { defaultProfile: string; profiles: { base: { url: string }; p1: { url: string } } };
  metrics: {
    calls: unknown;
    handled: unknown;
    fallback: unknown;
    escalated: unknown;
    attempts: unknown;
    rejected: unknown;
    by_model: unknown;
  };
  toolsDisabled: { tools: string[] };
}

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

function createTestApp(tmpDir: string, fallbackWorkspace: string) {
  const app = new Hono();
  const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
  app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
    settingsStore,
    fallbackWorkspace,
  }));
  return { app, settingsStore };
}

describe('Settings API Routes (workspace)', () => {
  let tmpDir: string;
  const FALLBACK = '/default/env-or-config-workspace';

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-settings-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe('GET /api/v2/settings/workspace', () => {
    it('возвращает fallback (env/config/default), если runtime-настройка не задана', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/workspace');
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({ workspace: FALLBACK, isOverridden: false, defaults: FALLBACK });
    });

    it('возвращает runtime-настройку после её сохранения', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      await app.request('/api/v2/settings/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: '/custom/ws' }),
      });
      const res = await app.request('/api/v2/settings/workspace');
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({ workspace: '/custom/ws', isOverridden: true, defaults: FALLBACK });
    });
  });

  describe('PUT /api/v2/settings/workspace', () => {
    it('сохраняет workspace и возвращает его', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: '  /trimmed/ws  ' }),
      });
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({ workspace: '/trimmed/ws' });
    });

    it('отклоняет пустой workspace', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: '   ' }),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('отклоняет отсутствующий workspace', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
    });

    it('не ломает другие runtime-настройки при перезаписи', async () => {
      const { app, settingsStore } = createTestApp(tmpDir, FALLBACK);
      await app.request('/api/v2/settings/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: '/first' }),
      });
      await app.request('/api/v2/settings/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: '/second' }),
      });
      const settings = await settingsStore.load();
      expect(settings.workspace).toBe('/second');
    });
  });

  describe('персистентность (переживание рестарта)', () => {
    it('новый инстанс store (эмуляция рестарта) читает сохранённое значение', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const put = await app.request('/api/v2/settings/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: '/persisted/ws' }),
      });
      expect(put.status).toBe(200);

      // Рестарт: новый store + новый роут поверх того же dataDir
      const restartedApp = new Hono();
      const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      restartedApp.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore: restartedStore,
        fallbackWorkspace: FALLBACK,
      }));

      const res = await restartedApp.request('/api/v2/settings/workspace');
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({ workspace: '/persisted/ws', isOverridden: true, defaults: FALLBACK });
    });

    it('значение записано в {dataDir}/settings.json атомарно (без tmp-хвостов)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      await app.request('/api/v2/settings/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: '/disk/ws' }),
      });
      const raw = await readFile(join(tmpDir, 'settings.json'), 'utf-8');
      const parsed = JSON.parse(raw);
      expect(parsed.workspace).toBe('/disk/ws');
      // в каталоге только settings.json, никаких .tmp.* файлов
      const files = await (await import('node:fs/promises')).readdir(tmpDir);
      expect(files.filter((f) => f.includes('.tmp.') || f.endsWith('.json'))).toEqual(['settings.json']);
    });
  });

  describe('GET /api/v2/settings/mcp', () => {
    it('возвращает пустой объект servers, если настройки не заданы', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/mcp');
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({ servers: {}, isOverridden: false, defaults: {} });
    });

    it('возвращает сохранённые настройки', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const servers = {
        github: {
          default: { plan: true, act: true },
          tools: { list_issues: { plan: true, act: false } },
        },
      };
      await app.request('/api/v2/settings/mcp', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ servers }),
      });
      const res = await app.request('/api/v2/settings/mcp');
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.servers).toEqual(servers);
    });
  });

  describe('PUT /api/v2/settings/mcp', () => {
    it('сохраняет настройки и возвращает их', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const servers = {
        github: {
          default: { plan: false, act: true },
        },
      };
      const res = await app.request('/api/v2/settings/mcp', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ servers }),
      });
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.servers).toEqual(servers);
    });

    it('отклоняет пустое имя сервера', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/mcp', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ servers: { '': { default: { plan: true, act: true } } } }),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('отклоняет не-boolean plan/act', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/mcp', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ servers: { github: { default: { plan: 'yes', act: true } } } }),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('отклоняет пустое имя инструмента в tools', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/mcp', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ servers: { github: { tools: { '': { plan: true, act: true } } } } }),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('отклоняет отсутствующий servers', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/mcp', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('не ломает workspace при перезаписи (общий settings.json)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      await app.request('/api/v2/settings/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: '/keep/ws' }),
      });
      await app.request('/api/v2/settings/mcp', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ servers: { github: { default: { plan: true, act: false } } } }),
      });
      const settings = await settingsLoad(tmpDir);
      expect(settings.workspace).toBe('/keep/ws');
      expect(settings.mcpServers?.github?.default).toEqual({ plan: true, act: false });
    });

    it('переживает рестарт: новый инстанс store читает mcpServers', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      await app.request('/api/v2/settings/mcp', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ servers: { gitlab: { default: { plan: false, act: true } } } }),
      });

      const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const mcp = await restartedStore.getMcpSettings();
      expect(mcp.gitlab?.default).toEqual({ plan: false, act: true });
    });
  });

  describe('Security (askTimeoutMs)', () => {
    it('GET /api/v2/settings/security возвращает дефолт askTimeoutMs=300000 (5 минут)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/security');
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.security.protectedPaths.enabled).toBe(true);
      expect(body.security.askTimeoutMs).toBe(300_000);
    });

    it('PUT /api/v2/settings/security сохраняет askTimeoutMs и GET возвращает его (переживает рестарт)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const put = await app.request('/api/v2/settings/security', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ security: { protectedPaths: { enabled: false }, askTimeoutMs: 15000 } }),
      });
      expect(put.status).toBe(200);

      const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const runtime = await restartedStore.getSecuritySettings();
      expect(runtime.protectedPaths?.enabled).toBe(false);
      expect(runtime.askTimeoutMs).toBe(15000);
    });

    it('PUT /api/v2/settings/security отклоняет невалидный askTimeoutMs (отрицательный/не целое)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const negative = await app.request('/api/v2/settings/security', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ security: { askTimeoutMs: -1 } }),
      });
      expect(negative.status).toBe(400);
      const negativeBody: SettingsBody = (await negative.json()) as SettingsBody;
      expect(negativeBody.error.code).toBe('VALIDATION_ERROR');

      const fractional = await app.request('/api/v2/settings/security', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ security: { askTimeoutMs: 12.5 } }),
      });
      expect(fractional.status).toBe(400);
    });

    it('PUT /api/v2/settings/security вызывает onSecurityChange с runtime-настройкой (live-применение)', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onSecurityChange = vi.fn(async (_runtime: Partial<SecurityRuntimeSettings>) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        onSecurityChange,
      }));

      const res = await app.request('/api/v2/settings/security', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ security: { askTimeoutMs: 20000 } }),
      });
      expect(res.status).toBe(200);
      expect(onSecurityChange).toHaveBeenCalledTimes(1);
      expect(onSecurityChange).toHaveBeenCalledWith({ askTimeoutMs: 20000 });
    });

    it('mergeSecurityConfig пробрасывает askTimeoutMs (runtime приоритетнее, дефолт 300000)', () => {
      const withAsk = mergeSecurityConfig(undefined, { askTimeoutMs: 5000 });
      expect(withAsk?.askTimeoutMs).toBe(5000);

      const defaultAsk = mergeSecurityConfig(undefined, { protectedPaths: { enabled: true } });
      expect(defaultAsk?.askTimeoutMs).toBe(300_000);
    });

    it('mergeSecurityConfig мёржит promptInjection по полям: runtime > base > дефолты', () => {
      const base = {
        ...defaultConfig.security,
        promptInjection: { enabled: true, wrapContent: false, mode: 'sanitize' as const },
      };

      // Умолчания схемы, когда ни конфига, ни runtime нет.
      expect(mergeSecurityConfig(undefined, { promptInjection: { enabled: false } })?.promptInjection)
        .toEqual({ enabled: false, wrapContent: true, mode: 'flag' });
      // Runtime приоритетнее базы по каждому полю (не заданное — из базы).
      expect(mergeSecurityConfig(base, { promptInjection: { mode: 'block' } })?.promptInjection)
        .toEqual({ enabled: true, wrapContent: false, mode: 'block' });
      expect(mergeSecurityConfig(base, {})?.promptInjection)
        .toEqual({ enabled: true, wrapContent: false, mode: 'sanitize' });
    });

    it('mergeSecurityConfig: wrapContent берётся только из base (runtime его не перекрывает)', () => {
      const base = {
        ...defaultConfig.security,
        promptInjection: { enabled: true, wrapContent: false, mode: 'flag' as const },
      };
      const merged = mergeSecurityConfig(base, {
        // Патч с лишним ключом: тип его не содержит, поведение — игнор.
        promptInjection: { enabled: false, wrapContent: true } as never,
      });
      expect(merged?.promptInjection).toEqual({ enabled: false, wrapContent: false, mode: 'flag' });
    });
  });

  describe('LLM Gateway (ADR-036)', () => {
    it('PUT /api/v2/settings/llm-gateway переживает рестарт', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      await app.request('/api/v2/settings/llm-gateway', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ llmGateway: { enabled: true, inputMode: 'block' } }),
      });

      const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const runtime = await restartedStore.getLlmGatewaySettings();
      expect(runtime.enabled).toBe(true);
      expect(runtime.inputMode).toBe('block');
    });

    it('mergeLlmGatewayConfig: runtime приоритетнее конфига, остальное наследуется из конфига', () => {
      const base: LLMGatewayConfig = {
        enabled: false,
        inputMode: 'obfuscate',
        logPayloads: false,
        payloadLogPath: '',
        rateLimit: { userPerMinute: 10, providerPerMinute: 20 },
        audit: { enabled: true, logPath: '/x/llm-gateway.jsonl' },
      };
      const merged = mergeLlmGatewayConfig(base, { enabled: true });
      expect(merged).toBeDefined();
      expect(merged!.enabled).toBe(true);
      expect(merged!.inputMode).toBe('obfuscate');
      expect(merged!.rateLimit).toEqual({ userPerMinute: 10, providerPerMinute: 20 });
      expect(merged!.audit.logPath).toBe('/x/llm-gateway.jsonl');
    });

    it('mergeLlmGatewayConfig: runtime включается даже если конфига нет', () => {
      const merged = mergeLlmGatewayConfig(undefined, { enabled: true, inputMode: 'block' });
      expect(merged).toBeDefined();
      expect(merged!.enabled).toBe(true);
      expect(merged!.inputMode).toBe('block');
      expect(merged!.rateLimit).toEqual({ userPerMinute: 60, providerPerMinute: 120 });
    });

    it('mergeLlmGatewayConfig: возвращает undefined если нет ни конфига, ни runtime', () => {
      expect(mergeLlmGatewayConfig(undefined, {})).toBeUndefined();
    });

    it('PUT /api/v2/settings/llm-gateway вызывает onLlmGatewayChange с runtime-настройкой (live-применение)', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onLlmGatewayChange = vi.fn(async (_runtime: Partial<LlmGatewayRuntimeSettings>) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        onLlmGatewayChange,
      }));

      const res = await app.request('/api/v2/settings/llm-gateway', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ llmGateway: { enabled: true, inputMode: 'block' } }),
      });
      expect(res.status).toBe(200);
      expect(onLlmGatewayChange).toHaveBeenCalledTimes(1);
      expect(onLlmGatewayChange).toHaveBeenCalledWith({ enabled: true, inputMode: 'block' });
    });

    it('PUT /api/v2/settings/llm-gateway await-ит асинхронный onLlmGatewayChange', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      let released = false;
      const onLlmGatewayChange = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 10));
        released = true;
      });
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        onLlmGatewayChange,
      }));

      const res = await app.request('/api/v2/settings/llm-gateway', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ llmGateway: { enabled: false } }),
      });
      expect(res.status).toBe(200);
      // Ответ не отдан раньше завершения колбэка
      expect(released).toBe(true);
    });

    it('PUT /workspace и PUT /mcp не вызывают onLlmGatewayChange', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onLlmGatewayChange = vi.fn();
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        onLlmGatewayChange,
      }));

      await app.request('/api/v2/settings/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: '/ws' }),
      });
      await app.request('/api/v2/settings/mcp', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ servers: { github: { default: { plan: true, act: true } } } }),
      });
      expect(onLlmGatewayChange).not.toHaveBeenCalled();
    });
  });

  describe('tools-policy (ADR-071 §2.3)', () => {
    it('GET возвращает fallback (config), если runtime не задан', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        fallbackToolsPolicy: 'available',
      }));
      const res = await app.request('/api/v2/settings/tools-policy');
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({ toolsPolicy: 'available', isOverridden: false, defaults: 'available' });
    });

    it('GET по умолчанию auto (ADR-071 §2.3)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/tools-policy');
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({ toolsPolicy: 'auto', isOverridden: false, defaults: 'auto' });
    });

    it('PUT сохраняет и GET возвращает; переживает рестарт', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const put = await app.request('/api/v2/settings/tools-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsPolicy: 'available' }),
      });
      expect(put.status).toBe(200);
      const putBody: SettingsBody = (await put.json()) as SettingsBody;
      expect(putBody).toEqual({ toolsPolicy: 'available' });

      const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      expect(await restartedStore.getToolsPolicy()).toBe('available');
    });

    it('PUT отклоняет неизвестную политику', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/tools-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsPolicy: 'all' }),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('PUT вызывает onToolsPolicyChange (live-применение)', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onToolsPolicyChange = vi.fn(async (_policy: string) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        onToolsPolicyChange,
      }));

      const res = await app.request('/api/v2/settings/tools-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsPolicy: 'auto' }),
      });
      expect(res.status).toBe(200);
      expect(onToolsPolicyChange).toHaveBeenCalledTimes(1);
      expect(onToolsPolicyChange).toHaveBeenCalledWith('auto');
    });
  });

  describe('tools-mode (режим предъявления инструментов)', () => {
    it('GET возвращает fallback (config), если runtime не задан', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        fallbackToolsMode: 'search',
        fallbackToolsModeThreshold: 50,
        fallbackToolsMaxLoaded: 10,
      }));
      const res = await app.request('/api/v2/settings/tools-mode');
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({
        toolsMode: 'search',
        modeThreshold: 50,
        maxLoaded: 10,
        isOverridden: false,
        defaults: { toolsMode: 'search', modeThreshold: 50, maxLoaded: 10 },
      });
    });

    it('GET по умолчанию auto / 50 000 / 30', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/tools-mode');
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({
        toolsMode: 'auto',
        modeThreshold: 50_000,
        maxLoaded: 30,
        isOverridden: false,
        defaults: { toolsMode: 'auto', modeThreshold: 50_000, maxLoaded: 30 },
      });
    });

    it('PUT сохраняет и GET возвращает; переживает рестарт', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const put = await app.request('/api/v2/settings/tools-mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsMode: 'search', modeThreshold: 25, maxLoaded: 12 }),
      });
      expect(put.status).toBe(200);
      const putBody: SettingsBody = (await put.json()) as SettingsBody;
      expect(putBody).toEqual({ toolsMode: 'search', modeThreshold: 25, maxLoaded: 12 });

      const get = await app.request('/api/v2/settings/tools-mode');
      const getBody: SettingsBody = (await get.json()) as SettingsBody;
      expect(getBody).toEqual({
        toolsMode: 'search',
        modeThreshold: 25,
        maxLoaded: 12,
        isOverridden: true,
        defaults: { toolsMode: 'auto', modeThreshold: 50_000, maxLoaded: 30 },
      });

      const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      expect(await restartedStore.getToolsMode()).toBe('search');
      expect(await restartedStore.getToolsModeThreshold()).toBe(25);
      expect(await restartedStore.getToolsMaxLoaded()).toBe(12);
    });

    it('PUT частичный: меняет только переданное поле', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      await app.request('/api/v2/settings/tools-mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsMode: 'direct', modeThreshold: 40, maxLoaded: 8 }),
      });
      const res = await app.request('/api/v2/settings/tools-mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modeThreshold: 60 }),
      });
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({ toolsMode: 'direct', modeThreshold: 60, maxLoaded: 8 });
    });

    it('PUT отклоняет невалидные значения', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const invalidBodies: Record<string, unknown>[] = [
        { toolsMode: 'all' },
        { modeThreshold: 0 },
        { modeThreshold: 1.5 },
        { modeThreshold: '10' },
        { maxLoaded: 0 },
        { maxLoaded: -1 },
        { maxLoaded: 2.5 },
      ];
      for (const body of invalidBodies) {
        const res = await app.request('/api/v2/settings/tools-mode', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(400);
        const parsed: SettingsBody = (await res.json()) as SettingsBody;
        expect(parsed.error.code).toBe('VALIDATION_ERROR');
      }
    });

    it('PUT вызывает onToolsModeChange (live-применение)', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onToolsModeChange = vi.fn(async (_settings: unknown) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        onToolsModeChange,
      }));

      const res = await app.request('/api/v2/settings/tools-mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsMode: 'search', modeThreshold: 20, maxLoaded: 5 }),
      });
      expect(res.status).toBe(200);
      expect(onToolsModeChange).toHaveBeenCalledTimes(1);
      expect(onToolsModeChange).toHaveBeenCalledWith({
        toolsMode: 'search',
        modeThreshold: 20,
        maxLoaded: 5,
      });
    });

    it('DELETE сбрасывает к fallback и live-применяет его', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onToolsModeChange = vi.fn(async (_settings: unknown) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        fallbackToolsMode: 'search',
        fallbackToolsModeThreshold: 50,
        fallbackToolsMaxLoaded: 10,
        onToolsModeChange,
      }));
      await app.request('/api/v2/settings/tools-mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsMode: 'direct', modeThreshold: 5, maxLoaded: 2 }),
      });

      const res = await app.request('/api/v2/settings/tools-mode', { method: 'DELETE' });
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({
        status: 'restored',
        toolsMode: 'search',
        modeThreshold: 50,
        maxLoaded: 10,
        isOverridden: false,
        defaults: { toolsMode: 'search', modeThreshold: 50, maxLoaded: 10 },
      });
      expect(onToolsModeChange).toHaveBeenLastCalledWith({
        toolsMode: 'search',
        modeThreshold: 50,
        maxLoaded: 10,
      });
      expect(await settingsStore.getToolsMode()).toBeUndefined();
      expect(await settingsStore.getToolsModeThreshold()).toBeUndefined();
      expect(await settingsStore.getToolsMaxLoaded()).toBeUndefined();
    });
  });

  describe('mcp-policy (ADR-071 §2.3)', () => {
    it('GET по умолчанию auto', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/mcp-policy');
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({ mcpPolicy: 'auto', isOverridden: false, defaults: 'auto' });
    });

    it('GET возвращает fallback (config), если runtime не задан', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        fallbackMcpPolicy: 'available',
      }));
      const res = await app.request('/api/v2/settings/mcp-policy');
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({ mcpPolicy: 'available', isOverridden: false, defaults: 'available' });
    });

    it('PUT сохраняет и GET возвращает; переживает рестарт', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const put = await app.request('/api/v2/settings/mcp-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcpPolicy: 'available' }),
      });
      expect(put.status).toBe(200);
      const putBody: SettingsBody = (await put.json()) as SettingsBody;
      expect(putBody).toEqual({ mcpPolicy: 'available' });

      const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      expect(await restartedStore.getMcpPolicy()).toBe('available');
    });

    it('PUT не затирает tools-policy (независимые настройки)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      await app.request('/api/v2/settings/tools-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsPolicy: 'consistency' }),
      });
      await app.request('/api/v2/settings/mcp-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcpPolicy: 'available' }),
      });
      const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      expect(await restartedStore.getToolsPolicy()).toBe('consistency');
      expect(await restartedStore.getMcpPolicy()).toBe('available');
    });

    it('PUT отклоняет неизвестную политику', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/mcp-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcpPolicy: 'all' }),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('PUT вызывает onMcpPolicyChange (live-применение)', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onMcpPolicyChange = vi.fn(async (_policy: string) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        onMcpPolicyChange,
      }));

      const res = await app.request('/api/v2/settings/mcp-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcpPolicy: 'available' }),
      });
      expect(res.status).toBe(200);
      expect(onMcpPolicyChange).toHaveBeenCalledTimes(1);
      expect(onMcpPolicyChange).toHaveBeenCalledWith('available');
    });
  });

  describe('mcp-network-policy (ADR-071 §2.3.1)', () => {
    it('GET по умолчанию возвращает deny приватных диапазонов', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/mcp-network-policy');
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.policy.mode).toBe('deny');
      expect(body.policy.list).toContain('10.0.0.0/8');
      expect(body.policy.list).toContain('127.0.0.0/8');
    });

    it('GET возвращает fallback (config), если runtime не задан', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        fallbackMcpNetworkPolicy: { mode: 'allow', list: ['10.0.0.0/8'] },
      }));
      const res = await app.request('/api/v2/settings/mcp-network-policy');
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({
        policy: { mode: 'allow', list: ['10.0.0.0/8'] },
        isOverridden: false,
        defaults: { mode: 'allow', list: ['10.0.0.0/8'] },
      });
    });

    it('PUT сохраняет, GET возвращает; переживает рестарт', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const put = await app.request('/api/v2/settings/mcp-network-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: { mode: 'allow', list: ['example.com', '192.168.0.0/16'] } }),
      });
      expect(put.status).toBe(200);
      const putBody: SettingsBody = (await put.json()) as SettingsBody;
      expect(putBody).toEqual({ policy: { mode: 'allow', list: ['example.com', '192.168.0.0/16'], exceptions: [] } });

      const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      expect(await restartedStore.getMcpNetworkPolicy()).toEqual({
        mode: 'allow',
        list: ['example.com', '192.168.0.0/16'],
        exceptions: [],
      });
    });

    it('PUT отклоняет неизвестный режим и не-массив списка', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const badMode = await app.request('/api/v2/settings/mcp-network-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: { mode: 'block', list: [] } }),
      });
      expect(badMode.status).toBe(400);
      const badModeBody: SettingsBody = (await badMode.json()) as SettingsBody;
      expect(badModeBody.error.code).toBe('VALIDATION_ERROR');

      const badList = await app.request('/api/v2/settings/mcp-network-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: { mode: 'deny', list: '10.0.0.0/8' } }),
      });
      expect(badList.status).toBe(400);
    });

    it('PUT принимает hostname-исключение (*.suffix) и сохраняет его', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/mcp-network-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          policy: {
            mode: 'deny',
            list: ['10.0.0.0/8'],
            exceptions: ['  *.svc.cluster.local  '],
          },
        }),
      });
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      // Исключение сохраняется нормализованным (trim).
      expect(body.policy).toEqual({
        mode: 'deny',
        list: ['10.0.0.0/8'],
        exceptions: ['*.svc.cluster.local'],
      });

      // Политика переживает рестарт.
      const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      expect(await restartedStore.getMcpNetworkPolicy()).toEqual({
        mode: 'deny',
        list: ['10.0.0.0/8'],
        exceptions: ['*.svc.cluster.local'],
      });
    });

    it('PUT отклоняет мусорное исключение точным сообщением (не обобщённым)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/mcp-network-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: { mode: 'deny', list: [], exceptions: ['bad host'] } }),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.message).toBe(
        'policy: невалидная запись "bad host" (ожидается hostname, *.suffix, CIDR или IP)',
      );
    });

    it('PUT отклоняет «*» в исключениях (fail-closed: исключение не разрешает любой хост)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/mcp-network-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: { mode: 'deny', list: [], exceptions: ['*'] } }),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.message).toBe(
        'policy: невалидная запись "*" (ожидается hostname, *.suffix, CIDR или IP)',
      );
    });

    it('PUT вызывает onMcpNetworkPolicyChange (live-применение)', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onMcpNetworkPolicyChange = vi.fn(async (_policy: unknown) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        onMcpNetworkPolicyChange,
      }));

      const res = await app.request('/api/v2/settings/mcp-network-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: { mode: 'allow', list: ['example.com'] } }),
      });
      expect(res.status).toBe(200);
      expect(onMcpNetworkPolicyChange).toHaveBeenCalledTimes(1);
      expect(onMcpNetworkPolicyChange).toHaveBeenCalledWith({ mode: 'allow', list: ['example.com'], exceptions: [] });
    });
  });

  describe('tools-disabled (ADR-071 §2.6)', () => {
    it('GET по умолчанию возвращает пустой конфиг', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/tools-disabled');
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({
        toolsDisabled: { capabilities: [], tools: [] },
        isOverridden: false,
        defaults: { capabilities: [], tools: [] },
      });
    });

    it('GET возвращает fallback (config), если runtime не задан', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        fallbackToolsDisabled: { capabilities: ['web'], tools: ['git_read'] },
      }));
      const res = await app.request('/api/v2/settings/tools-disabled');
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({
        toolsDisabled: { capabilities: ['web'], tools: ['git_read'] },
        isOverridden: false,
        defaults: { capabilities: ['web'], tools: ['git_read'] },
      });
    });

    it('PUT сохраняет, GET возвращает; переживает рестарт', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const put = await app.request('/api/v2/settings/tools-disabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsDisabled: { capabilities: ['git_read'], tools: ['web_search'] } }),
      });
      expect(put.status).toBe(200);
      const putBody: SettingsBody = (await put.json()) as SettingsBody;
      expect(putBody).toEqual({ toolsDisabled: { capabilities: ['git_read'], tools: ['web_search'] } });

      const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      expect(await restartedStore.getToolsDisabled()).toEqual({
        capabilities: ['git_read'],
        tools: ['web_search'],
      });
    });

    it('PUT отклоняет неизвестную capability (Zod enum)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/tools-disabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsDisabled: { capabilities: ['nope'], tools: [] } }),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('PUT отклоняет capability runtime (ядро сессии)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/tools-disabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsDisabled: { capabilities: ['runtime'], tools: [] } }),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.message).toContain('runtime');
    });

    it('PUT принимает capability user (отключаемая группа профиля)', async () => {
      const { app } = createTestApp(tmpDir, FALLBACK);
      const res = await app.request('/api/v2/settings/tools-disabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsDisabled: { capabilities: ['user'], tools: [] } }),
      });
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.toolsDisabled).toEqual({ capabilities: ['user'], tools: [] });
    });

    it('PUT отклоняет инструмент с capability runtime (knownTools)', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        knownTools: () => [
          { name: 'plan_read', capabilities: ['runtime'] },
          { name: 'git_read', capabilities: ['git_read'] },
        ],
      }));
      const res = await app.request('/api/v2/settings/tools-disabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsDisabled: { capabilities: [], tools: ['plan_read'] } }),
      });
      expect(res.status).toBe(400);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.error.message).toContain('plan_read');
    });

    it('PUT принимает неизвестное имя инструмента (динамический MCP-реестр)', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        knownTools: () => [{ name: 'git_read', capabilities: ['git_read'] }],
      }));
      const res = await app.request('/api/v2/settings/tools-disabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsDisabled: { capabilities: [], tools: ['srvA_search'] } }),
      });
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.toolsDisabled.tools).toEqual(['srvA_search']);
    });

    it('PUT вызывает onToolsDisabledChange (live-применение)', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onToolsDisabledChange = vi.fn(async (_config: unknown) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        onToolsDisabledChange,
      }));
      const res = await app.request('/api/v2/settings/tools-disabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsDisabled: { capabilities: ['git_read'], tools: [] } }),
      });
      expect(res.status).toBe(200);
      expect(onToolsDisabledChange).toHaveBeenCalledTimes(1);
      expect(onToolsDisabledChange).toHaveBeenCalledWith({ capabilities: ['git_read'], tools: [] });
    });
  });

  describe('ADR-072 Ф2: сброс runtime-настроек к умолчанию (GET meta + DELETE)', () => {
    it('DELETE /workspace очищает override и возвращает fallback', async () => {
      const { app, settingsStore } = createTestApp(tmpDir, FALLBACK);
      await app.request('/api/v2/settings/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: '/custom/ws' }),
      });

      const res = await app.request('/api/v2/settings/workspace', { method: 'DELETE' });
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({
        status: 'restored',
        workspace: FALLBACK,
        isOverridden: false,
        defaults: FALLBACK,
      });
      expect(await settingsStore.getWorkspace()).toBeUndefined();

      const get = await app.request('/api/v2/settings/workspace');
      const getBody: SettingsBody = (await get.json()) as SettingsBody;
      expect(getBody.workspace).toBe(FALLBACK);
      expect(getBody.isOverridden).toBe(false);
    });

    it('DELETE /mcp очищает override и отдаёт пустой дефолт', async () => {
      const { app, settingsStore } = createTestApp(tmpDir, FALLBACK);
      await app.request('/api/v2/settings/mcp', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ servers: { github: { default: { plan: true, act: true } } } }),
      });

      const res = await app.request('/api/v2/settings/mcp', { method: 'DELETE' });
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body).toEqual({ status: 'restored', servers: {}, isOverridden: false, defaults: {} });
      expect(await settingsStore.getMcpSettings()).toEqual({});

      const getBody: SettingsBody = (await (await app.request('/api/v2/settings/mcp')).json()) as SettingsBody;
      expect(getBody.isOverridden).toBe(false);
    });

    it('GET /llm-gateway отдаёт эффективное значение (runtime поверх config-дефолта) + meta', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        fallbackLlmGateway: {
          enabled: true,
          inputMode: 'block',
          rateLimit: { userPerMinute: 5, providerPerMinute: 7 },
        },
      }));
      await app.request('/api/v2/settings/llm-gateway', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ llmGateway: { enabled: false } }),
      });

      const body: SettingsBody = (await (await app.request('/api/v2/settings/llm-gateway')).json()) as SettingsBody;
      expect(body.llmGateway).toEqual({
        enabled: false,
        inputMode: 'block',
        logPayloads: false,
        rateLimit: { userPerMinute: 5, providerPerMinute: 7 },
      });
      expect(body.isOverridden).toBe(true);
      expect(body.defaults).toEqual({
        enabled: true,
        inputMode: 'block',
        logPayloads: false,
        rateLimit: { userPerMinute: 5, providerPerMinute: 7 },
      });
    });

    it('DELETE /llm-gateway очищает override, live-применяет {} и отдаёт дефолт', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onLlmGatewayChange = vi.fn(async (_runtime: Partial<LlmGatewayRuntimeSettings>) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        onLlmGatewayChange,
        fallbackLlmGateway: { enabled: true, inputMode: 'block' },
      }));
      await app.request('/api/v2/settings/llm-gateway', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ llmGateway: { enabled: false } }),
      });

      const res = await app.request('/api/v2/settings/llm-gateway', { method: 'DELETE' });
      expect(res.status).toBe(200);
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.status).toBe('restored');
      expect(body.isOverridden).toBe(false);
      expect(body.llmGateway).toEqual(body.defaults);
      expect(body.defaults.rateLimit).toEqual({ userPerMinute: 60, providerPerMinute: 120 });
      expect(onLlmGatewayChange).toHaveBeenLastCalledWith({});
      expect(await settingsStore.getLlmGatewaySettings()).toEqual({});
    });

    it('GET /security отдаёт эффективное значение + meta, DELETE сбрасывает promptInjection', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onSecurityChange = vi.fn(async (_runtime: Partial<SecurityRuntimeSettings>) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        onSecurityChange,
        fallbackSecurity: { protectedPaths: { enabled: false }, askTimeoutMs: 1234 },
        fallbackPromptInjection: { enabled: false, wrapContent: true, mode: 'sanitize' },
      }));

      const defaults = {
        protectedPaths: { enabled: false },
        askTimeoutMs: 1234,
        promptInjection: { enabled: false, wrapContent: true, mode: 'sanitize' },
      };
      const initial: SettingsBody = (await (await app.request('/api/v2/settings/security')).json()) as SettingsBody;
      expect(initial.security).toEqual(defaults);
      expect(initial.isOverridden).toBe(false);
      expect(initial.defaults).toEqual(defaults);
      expect(initial.source).toBe('config');
      expect(initial.envLocked).toBe(false);
      expect(initial.envLockedFields).toEqual([]);
      expect(initial.restartRequired).toBe(false);

      await app.request('/api/v2/settings/security', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          security: { protectedPaths: { enabled: true }, askTimeoutMs: 999, promptInjection: { mode: 'block' } },
        }),
      });
      const overridden: SettingsBody = (await (await app.request('/api/v2/settings/security')).json()) as SettingsBody;
      expect(overridden.security).toEqual({
        protectedPaths: { enabled: true },
        askTimeoutMs: 999,
        promptInjection: { enabled: false, wrapContent: true, mode: 'block' },
      });
      expect(overridden.isOverridden).toBe(true);

      const res = await app.request('/api/v2/settings/security', { method: 'DELETE' });
      const body: SettingsBody = (await res.json()) as SettingsBody;
      expect(body.status).toBe('restored');
      // DELETE сбрасывает runtime-патч promptInjection; легаси-поля секции не трогает.
      expect(body.security).toEqual({
        protectedPaths: { enabled: true },
        askTimeoutMs: 999,
        promptInjection: { enabled: false, wrapContent: true, mode: 'sanitize' },
      });
      expect(body.isOverridden).toBe(true);
      expect(body.defaults).toEqual(defaults);
      expect(onSecurityChange).toHaveBeenLastCalledWith({
        protectedPaths: { enabled: true },
        askTimeoutMs: 999,
      });
      expect(await settingsStore.getSecuritySettings()).toEqual({
        protectedPaths: { enabled: true },
        askTimeoutMs: 999,
      });
    });

    it('DELETE /security сбрасывает runtime-секцию целиком, когда других полей нет', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
      }));

      await app.request('/api/v2/settings/security', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ security: { promptInjection: { enabled: false } } }),
      });
      const res = await app.request('/api/v2/settings/security', { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(await settingsStore.getSecuritySettings()).toEqual({});
    });

    describe('Защита от prompt injection (ADR-023)', () => {
      it('GET отдаёт эффективные значения, источник и базу', async () => {
        const app = new Hono();
        const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
        app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
          settingsStore,
          fallbackWorkspace: FALLBACK,
          fallbackPromptInjection: { enabled: true, wrapContent: false, mode: 'flag' },
        }));

        const initial: SettingsBody = (await (await app.request('/api/v2/settings/security')).json()) as SettingsBody;
        expect(initial.security.promptInjection).toEqual({
          enabled: true,
          wrapContent: false,
          mode: 'flag',
        });
        // Оба поля равны дефолтам схемы → «по умолчанию».
        expect(initial.source).toBe('default');

        await app.request('/api/v2/settings/security', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ security: { promptInjection: { mode: 'block' } } }),
        });
        const overridden: SettingsBody = (await (await app.request('/api/v2/settings/security')).json()) as SettingsBody;
        expect(overridden.security.promptInjection).toEqual({
          enabled: true,
          wrapContent: false,
          mode: 'block',
        });
        expect(overridden.source).toBe('runtime');
      });

      it('PUT — частичное обновление: незаданное поле сохраняется', async () => {
        const app = new Hono();
        const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
        app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
          settingsStore,
          fallbackWorkspace: FALLBACK,
        }));

        await app.request('/api/v2/settings/security', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ security: { promptInjection: { enabled: false, mode: 'sanitize' } } }),
        });
        const res = await app.request('/api/v2/settings/security', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ security: { promptInjection: { mode: 'block' } } }),
        });
        expect(res.status).toBe(200);
        expect(await settingsStore.getSecuritySettings()).toEqual({
          promptInjection: { enabled: false, mode: 'block' },
        });
      });

      it('PUT сохраняет runtime и live-применяет (onSecurityChange с promptInjection)', async () => {
        const app = new Hono();
        const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
        const onSecurityChange = vi.fn(async (_runtime: Partial<SecurityRuntimeSettings>) => {});
        app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
          settingsStore,
          fallbackWorkspace: FALLBACK,
          onSecurityChange,
        }));

        const res = await app.request('/api/v2/settings/security', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ security: { promptInjection: { enabled: false, mode: 'sanitize' } } }),
        });
        expect(res.status).toBe(200);
        expect(onSecurityChange).toHaveBeenCalledWith({
          promptInjection: { enabled: false, mode: 'sanitize' },
        });

        const restarted = new RuntimeSettingsStore({ dataDir: tmpDir });
        expect((await restarted.getSecuritySettings()).promptInjection).toEqual({
          enabled: false,
          mode: 'sanitize',
        });
      });

      it('PUT валидирует строго: неизвестный ключ, тип и режим → 400', async () => {
        const app = new Hono();
        const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
        app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
          settingsStore,
          fallbackWorkspace: FALLBACK,
        }));

        for (const security of [
          { promptInjection: { wrapContent: false } },
          { promptInjection: { enabled: 'yes' } },
          { promptInjection: { mode: 'explode' } },
          { promptInjection: 'on' },
          { unknownKey: true },
          { protectedPaths: { enabled: false, extra: 1 } },
        ]) {
          const res = await app.request('/api/v2/settings/security', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ security }),
          });
          expect(res.status).toBe(400);
          expect(((await res.json()) as SettingsBody).error.code).toBe('VALIDATION_ERROR');
        }
        expect(await settingsStore.getSecuritySettings()).toEqual({});
      });

      it('PUT с env-фиксацией → 409 ENV_LOCKED (ни одно поле запроса не применяется)', async () => {
        const app = new Hono();
        const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
        app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
          settingsStore,
          fallbackWorkspace: FALLBACK,
          env: { SYNTH_SECURITY_PROMPT_INJECTION_MODE: 'block' },
        }));

        const res = await app.request('/api/v2/settings/security', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            security: { protectedPaths: { enabled: false }, promptInjection: { mode: 'flag' } },
          }),
        });
        expect(res.status).toBe(409);
        const body: SettingsBody = (await res.json()) as SettingsBody;
        expect(body.error.code).toBe('ENV_LOCKED');
        expect(body.error.fields).toEqual(['mode']);
        // Частичного применения нет.
        expect(await settingsStore.getSecuritySettings()).toEqual({});

        // Незафиксированное поле менять можно.
        const ok = await app.request('/api/v2/settings/security', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ security: { promptInjection: { enabled: false } } }),
        });
        expect(ok.status).toBe(200);
        expect((await settingsStore.getSecuritySettings()).promptInjection).toEqual({ enabled: false });
      });

      it('env перекрывает runtime и config, GET отдаёт env-фиксацию', async () => {
        const app = new Hono();
        const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
        await settingsStore.setSecuritySettings({ promptInjection: { enabled: false, mode: 'flag' } });
        app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
          settingsStore,
          fallbackWorkspace: FALLBACK,
          fallbackPromptInjection: { enabled: true, wrapContent: true, mode: 'flag' },
          env: { SYNTH_SECURITY_PROMPT_INJECTION_ENABLED: '1' },
        }));

        const body: SettingsBody = (await (await app.request('/api/v2/settings/security')).json()) as SettingsBody;
        expect(body.security.promptInjection).toEqual({
          enabled: true,
          wrapContent: true,
          mode: 'flag',
        });
        expect(body.source).toBe('env');
        expect(body.envLocked).toBe(true);
        expect(body.envLockedFields).toEqual(['enabled']);
      });

      it('DELETE с env-фиксацией → 409, runtime не тронут', async () => {
        const app = new Hono();
        const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
        await settingsStore.setSecuritySettings({ promptInjection: { enabled: false, mode: 'sanitize' } });
        app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
          settingsStore,
          fallbackWorkspace: FALLBACK,
          env: { SYNTH_SECURITY_PROMPT_INJECTION_MODE: 'flag' },
        }));

        const res = await app.request('/api/v2/settings/security', { method: 'DELETE' });
        expect(res.status).toBe(409);
        const body: SettingsBody = (await res.json()) as SettingsBody;
        expect(body.error.code).toBe('ENV_LOCKED');
        expect(body.error.fields).toEqual(['mode']);
        expect((await settingsStore.getSecuritySettings()).promptInjection).toEqual({
          enabled: false,
          mode: 'sanitize',
        });
      });
    });


    it('DELETE /tools-policy сбрасывает к fallback и live-применяет его', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onToolsPolicyChange = vi.fn(async (_policy: string) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        fallbackToolsPolicy: 'available',
        onToolsPolicyChange,
      }));
      await app.request('/api/v2/settings/tools-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsPolicy: 'consistency' }),
      });

      const body: SettingsBody = (await (await app.request('/api/v2/settings/tools-policy', { method: 'DELETE' })).json()) as SettingsBody;
      expect(body).toEqual({ status: 'restored', toolsPolicy: 'available', isOverridden: false, defaults: 'available' });
      expect(onToolsPolicyChange).toHaveBeenLastCalledWith('available');
      expect(await settingsStore.getToolsPolicy()).toBeUndefined();
    });

    it('DELETE /mcp-policy сбрасывает к fallback и live-применяет его', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onMcpPolicyChange = vi.fn(async (_policy: string) => {});
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        fallbackMcpPolicy: 'available',
        onMcpPolicyChange,
      }));
      await app.request('/api/v2/settings/mcp-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcpPolicy: 'consistency' }),
      });

      const body: SettingsBody = (await (await app.request('/api/v2/settings/mcp-policy', { method: 'DELETE' })).json()) as SettingsBody;
      expect(body).toEqual({ status: 'restored', mcpPolicy: 'available', isOverridden: false, defaults: 'available' });
      expect(onMcpPolicyChange).toHaveBeenLastCalledWith('available');
      expect(await settingsStore.getMcpPolicy()).toBeUndefined();
    });

    it('DELETE /mcp-network-policy сбрасывает к fallback и live-применяет его', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onMcpNetworkPolicyChange = vi.fn(async (_policy: unknown) => {});
      const fallback = { mode: 'allow' as const, list: ['10.0.0.0/8'] };
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        fallbackMcpNetworkPolicy: fallback,
        onMcpNetworkPolicyChange,
      }));
      await app.request('/api/v2/settings/mcp-network-policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: { mode: 'deny', list: [] } }),
      });

      const body: SettingsBody = (await (await app.request('/api/v2/settings/mcp-network-policy', { method: 'DELETE' })).json()) as SettingsBody;
      expect(body).toEqual({ status: 'restored', policy: fallback, isOverridden: false, defaults: fallback });
      expect(onMcpNetworkPolicyChange).toHaveBeenLastCalledWith(fallback);
      expect(await settingsStore.getMcpNetworkPolicy()).toBeUndefined();
    });

    it('DELETE /tools-disabled сбрасывает к fallback и live-применяет его', async () => {
      const app = new Hono();
      const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
      const onToolsDisabledChange = vi.fn(async (_config: unknown) => {});
      const fallback = { capabilities: ['web'], tools: ['git_read'] };
      app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
        settingsStore,
        fallbackWorkspace: FALLBACK,
        fallbackToolsDisabled: fallback,
        onToolsDisabledChange,
      }));
      await app.request('/api/v2/settings/tools-disabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolsDisabled: { capabilities: [], tools: ['srvA_search'] } }),
      });

      const body: SettingsBody = (await (await app.request('/api/v2/settings/tools-disabled', { method: 'DELETE' })).json()) as SettingsBody;
      expect(body).toEqual({ status: 'restored', toolsDisabled: fallback, isOverridden: false, defaults: fallback });
      expect(onToolsDisabledChange).toHaveBeenLastCalledWith(fallback);
      expect(await settingsStore.getToolsDisabled()).toBeUndefined();
    });
  });
});

describe('Settings API Routes — default-agent (админка «Агенты»)', () => {
  let tmpDir: string;
  const FALLBACK = '/fallback/workspace';

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-settings-default-agent-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('GET возвращает DEFAULT_AGENT_ID, если ни runtime, ни config не заданы', async () => {
    const { app } = createTestApp(tmpDir, FALLBACK);
    const res = await app.request('/api/v2/settings/default-agent');
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body).toEqual({ defaultAgent: DEFAULT_AGENT_ID, isOverridden: false, defaults: DEFAULT_AGENT_ID });
  });

  it('GET возвращает fallback из deps, если runtime не задан', async () => {
    const app = new Hono();
    const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
      settingsStore,
      fallbackWorkspace: FALLBACK,
      fallbackDefaultAgent: 'researcher',
    }));
    const res = await app.request('/api/v2/settings/default-agent');
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body).toEqual({ defaultAgent: 'researcher', isOverridden: false, defaults: 'researcher' });
  });

  it('PUT сохраняет и GET возвращает; переживает рестарт', async () => {
    const { app } = createTestApp(tmpDir, FALLBACK);
    const put = await app.request('/api/v2/settings/default-agent', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultAgent: 'fixer' }),
    });
    expect(put.status).toBe(200);
    const putBody: SettingsBody = (await put.json()) as SettingsBody;
    expect(putBody).toEqual({ defaultAgent: 'fixer' });

    const restartedStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await restartedStore.getDefaultAgent()).toBe('fixer');

    const getRes = await app.request('/api/v2/settings/default-agent');
    const getBody: SettingsBody = (await getRes.json()) as SettingsBody;
    expect(getBody).toEqual({ defaultAgent: 'fixer', isOverridden: true, defaults: DEFAULT_AGENT_ID });
  });

  it('PUT отклоняет пустой id', async () => {
    const { app } = createTestApp(tmpDir, FALLBACK);
    const res = await app.request('/api/v2/settings/default-agent', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultAgent: '   ' }),
    });
    expect(res.status).toBe(400);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('PUT тримит id и сохраняет trimmed-значение', async () => {
    const { app } = createTestApp(tmpDir, FALLBACK);
    const res = await app.request('/api/v2/settings/default-agent', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultAgent: '  fixer  ' }),
    });
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body).toEqual({ defaultAgent: 'fixer' });
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await store.getDefaultAgent()).toBe('fixer');
  });

  it('PUT отклоняет id с недопустимыми символами', async () => {
    const { app } = createTestApp(tmpDir, FALLBACK);
    const res = await app.request('/api/v2/settings/default-agent', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultAgent: 'Dev Agent!' }),
    });
    expect(res.status).toBe(400);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('PUT вызывает onDefaultAgentChange (live-применение)', async () => {
    const app = new Hono();
    const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    const onDefaultAgentChange = vi.fn(async (_id: string) => {});
    app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
      settingsStore,
      fallbackWorkspace: FALLBACK,
      onDefaultAgentChange,
    }));

    const res = await app.request('/api/v2/settings/default-agent', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultAgent: 'fixer' }),
    });
    expect(res.status).toBe(200);
    expect(onDefaultAgentChange).toHaveBeenCalledWith('fixer');
  });

  it('DELETE сбрасывает к fallback и live-применяет его', async () => {
    const app = new Hono();
    const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    const onDefaultAgentChange = vi.fn(async (_id: string) => {});
    app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
      settingsStore,
      fallbackWorkspace: FALLBACK,
      fallbackDefaultAgent: 'researcher',
      onDefaultAgentChange,
    }));
    await app.request('/api/v2/settings/default-agent', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultAgent: 'fixer' }),
    });

    const body: SettingsBody = (await (await app.request('/api/v2/settings/default-agent', { method: 'DELETE' })).json()) as SettingsBody;
    expect(body).toEqual({ status: 'restored', defaultAgent: 'researcher', isOverridden: false, defaults: 'researcher' });
    expect(onDefaultAgentChange).toHaveBeenLastCalledWith('researcher');
    expect(await settingsStore.getDefaultAgent()).toBeUndefined();
  });
});

async function settingsLoad(tmpDir: string): Promise<{ workspace?: string; mcpServers?: Record<string, Record<string, { plan?: boolean; act?: boolean }>> }> {
  const raw = await readFile(join(tmpDir, 'settings.json'), 'utf-8');
  return JSON.parse(raw);
}

describe('Settings API Routes (workspace-policy, ADR-075)', () => {
  let tmpDir: string;
  const FALLBACK = '/default/ws';

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-settings-wsp-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('GET: дефолт confirm при отсутствии runtime/конфига', async () => {
    const { app } = createTestApp(tmpDir, FALLBACK);
    const body: SettingsBody = (await (await app.request('/api/v2/settings/workspace-policy')).json()) as SettingsBody;
    expect(body).toEqual({ outsideRoot: 'confirm', isOverridden: false, defaults: 'confirm' });
  });

  it('PUT: сохраняет политику и live-применяет её', async () => {
    const app = new Hono();
    const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    const onWorkspacePolicyChange = vi.fn(async (_p: string) => {});
    app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
      settingsStore,
      fallbackWorkspace: FALLBACK,
      fallbackWorkspaceOutsideRootPolicy: 'confirm',
      onWorkspacePolicyChange,
    }));

    const put = await app.request('/api/v2/settings/workspace-policy', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outsideRoot: 'deny' }),
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ outsideRoot: 'deny' });
    expect(onWorkspacePolicyChange).toHaveBeenCalledWith('deny');
    expect(await settingsStore.getWorkspacePolicy()).toBe('deny');

    const get: SettingsBody = (await (await app.request('/api/v2/settings/workspace-policy')).json()) as SettingsBody;
    expect(get).toEqual({ outsideRoot: 'deny', isOverridden: true, defaults: 'confirm' });
  });

  it('PUT: невалидное значение отклоняется (400)', async () => {
    const { app } = createTestApp(tmpDir, FALLBACK);
    const res = await app.request('/api/v2/settings/workspace-policy', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outsideRoot: 'allow' }),
    });
    expect(res.status).toBe(400);
  });

  it('DELETE: сбрасывает к fallback', async () => {
    const app = new Hono();
    const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
      settingsStore,
      fallbackWorkspace: FALLBACK,
      fallbackWorkspaceOutsideRootPolicy: 'deny',
    }));
    await app.request('/api/v2/settings/workspace-policy', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outsideRoot: 'confirm' }),
    });
    const body: SettingsBody = (await (await app.request('/api/v2/settings/workspace-policy', { method: 'DELETE' })).json()) as SettingsBody;
    expect(body).toEqual({ status: 'restored', outsideRoot: 'deny', isOverridden: false, defaults: 'deny' });
    expect(await settingsStore.getWorkspacePolicy()).toBeUndefined();
  });

  it('workspacePolicyReadOnly: GET отдаёт fallback + readOnly, PUT/DELETE → 403', async () => {
    const app = new Hono();
    const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    const onWorkspacePolicyChange = vi.fn(async (_p: string) => {});
    app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
      settingsStore,
      fallbackWorkspace: FALLBACK,
      fallbackWorkspaceOutsideRootPolicy: 'deny',
      workspacePolicyReadOnly: true,
      onWorkspacePolicyChange,
    }));

    const get = await app.request('/api/v2/settings/workspace-policy');
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({
      outsideRoot: 'deny', isOverridden: false, defaults: 'deny', readOnly: true,
    });

    const put = await app.request('/api/v2/settings/workspace-policy', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outsideRoot: 'confirm' }),
    });
    expect(put.status).toBe(403);
    expect(((await put.json()) as SettingsBody).error.code).toBe('WORKSPACE_POLICY_READ_ONLY');
    expect(onWorkspacePolicyChange).not.toHaveBeenCalled();
    expect(await settingsStore.getWorkspacePolicy()).toBeUndefined();

    const del = await app.request('/api/v2/settings/workspace-policy', { method: 'DELETE' });
    expect(del.status).toBe(403);
    expect(((await del.json()) as SettingsBody).error.code).toBe('WORKSPACE_POLICY_READ_ONLY');
  });
});

describe('Settings API Routes (events, ADR-089)', () => {
  let tmpDir: string;
  const FALLBACK = '/default/env-or-config-workspace';

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-settings-events-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeEventsApp(
    fallbackEvents?: Partial<import('../../storage/runtime-settings.js').EventsRuntimeSettings>,
    opts?: { eventsWriteGuard?: import('hono').MiddlewareHandler },
  ) {
    const app = new Hono();
    const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    const onEventsChange = vi.fn(async (_e: unknown) => {});
    app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
      settingsStore,
      fallbackWorkspace: FALLBACK,
      ...(fallbackEvents ? { fallbackEvents } : {}),
      onEventsChange,
    }, opts ?? {}));
    return { app, settingsStore, onEventsChange };
  }

  it('GET /events — эффективные дефолты без runtime, isOverridden false', async () => {
    const { app } = makeEventsApp();
    const res = await app.request('/api/v2/settings/events');
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.isOverridden).toBe(false);
    expect(body.defaults).toEqual({
      enabled: true,
      defaultMode: 'bound',
      ephemeralTtl: '24h',
      journalRetentionDays: 30,
      allowedSources: [],
      unknownAgentTemplate: 'drop',
      keyRateLimitPerMinute: 0,
      decisionRouting: false,
      autoBind: false,
      autoBindAgentTemplate: '',
      identityMap: {},
    });
    expect(body.events).toEqual(body.defaults);
  });

  it('GET /events — fallbackEvents из config перекрывает дефолты', async () => {
    const { app } = makeEventsApp({ enabled: false, ephemeralTtl: '1h', journalRetentionDays: 7 });
    const body: SettingsBody = (await (await app.request('/api/v2/settings/events')).json()) as SettingsBody;
    expect(body.defaults.enabled).toBe(false);
    expect(body.defaults.ephemeralTtl).toBe('1h');
    expect(body.defaults.journalRetentionDays).toBe(7);
    expect(body.events).toEqual(body.defaults);
  });

  it('PUT /events — сохраняет патч, применяет поверх дефолтов, вызывает onEventsChange', async () => {
    const { app, settingsStore, onEventsChange } = makeEventsApp();
    const res = await app.request('/api/v2/settings/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: { enabled: false, keyRateLimitPerMinute: 10, allowedSources: ['telegram'] } }),
    });
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.events).toMatchObject({ enabled: false, keyRateLimitPerMinute: 10, allowedSources: ['telegram'] });
    // Незаданные поля — дефолты.
    expect(body.events.defaultMode).toBe('bound');
    expect(await settingsStore.getEvents()).toEqual({ enabled: false, keyRateLimitPerMinute: 10, allowedSources: ['telegram'] });
    expect(onEventsChange).toHaveBeenCalledOnce();

    // GET отражает override.
    const get: SettingsBody = (await (await app.request('/api/v2/settings/events')).json()) as SettingsBody;
    expect(get.isOverridden).toBe(true);
    expect(get.events.enabled).toBe(false);
  });

  it('PUT /events — autoBind/autoBindAgentTemplate сохраняются и применяются (ADR-089)', async () => {
    const { app, settingsStore, onEventsChange } = makeEventsApp();
    const res = await app.request('/api/v2/settings/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: { autoBind: true, autoBindAgentTemplate: 'assistant' } }),
    });
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.events).toMatchObject({ autoBind: true, autoBindAgentTemplate: 'assistant' });
    expect(await settingsStore.getEvents()).toEqual({ autoBind: true, autoBindAgentTemplate: 'assistant' });
    expect(onEventsChange).toHaveBeenCalledWith(
      expect.objectContaining({ autoBind: true, autoBindAgentTemplate: 'assistant' }),
    );
  });

  it('PUT /events — identityMap сохраняется и применяется (ADR-089)', async () => {
    const { app, settingsStore, onEventsChange } = makeEventsApp();
    const res = await app.request('/api/v2/settings/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: { identityMap: { 'chat:telegram:1': 'u-1', 'tg:2': 'u-2' } } }),
    });
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.events).toMatchObject({
      identityMap: { 'chat:telegram:1': 'u-1', 'tg:2': 'u-2' },
    });
    expect(await settingsStore.getEvents()).toEqual({
      identityMap: { 'chat:telegram:1': 'u-1', 'tg:2': 'u-2' },
    });
    expect(onEventsChange).toHaveBeenCalledWith(
      expect.objectContaining({ identityMap: { 'chat:telegram:1': 'u-1', 'tg:2': 'u-2' } }),
    );
  });

  it('PUT /events — невалидные поля → 400 VALIDATION_ERROR', async () => {
    const { app, onEventsChange } = makeEventsApp();
    const cases: unknown[] = [
      { events: 'nope' },
      { events: { defaultMode: 'bogus' } },
      { events: { journalRetentionDays: -1 } },
      { events: { keyRateLimitPerMinute: -1 } },
      { events: { allowedSources: 'telegram' } },
      { events: { unknownAgentTemplate: 'ghost' } },
      { events: { ephemeralTtl: '' } },
      { events: { decisionRouting: 'yes' } },
      { events: { autoBind: 'yes' } },
      { events: { autoBindAgentTemplate: 123 } },
      { events: { identityMap: 'nope' } },
      { events: { identityMap: { k: 123 } } },
    ];
    for (const body of cases) {
      const res = await app.request('/api/v2/settings/events', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as SettingsBody).error.code).toBe('VALIDATION_ERROR');
    }
    expect(onEventsChange).not.toHaveBeenCalled();
  });

  it('DELETE /events — сбрасывает к дефолтам и вызывает onEventsChange', async () => {
    const { app, settingsStore, onEventsChange } = makeEventsApp();
    await app.request('/api/v2/settings/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: { enabled: false } }),
    });
    const res = await app.request('/api/v2/settings/events', { method: 'DELETE' });
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.status).toBe('restored');
    expect(body.isOverridden).toBe(false);
    expect(body.events.enabled).toBe(true);
    expect(await settingsStore.getEvents()).toEqual({});
    expect(onEventsChange).toHaveBeenCalledTimes(2);
  });

  it('eventsWriteGuard отклоняет PUT/DELETE, GET остаётся доступен', async () => {
    const deny: import('hono').MiddlewareHandler = async (c) =>
      c.json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403);
    const { app, settingsStore } = makeEventsApp(undefined, { eventsWriteGuard: deny });

    expect((await app.request('/api/v2/settings/events')).status).toBe(200);

    const put = await app.request('/api/v2/settings/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: { enabled: false } }),
    });
    expect(put.status).toBe(403);
    expect(await settingsStore.getEvents()).toEqual({});

    const del = await app.request('/api/v2/settings/events', { method: 'DELETE' });
    expect(del.status).toBe(403);
  });
});

describe('Settings API Routes (decision, ADR-084)', () => {
  let tmpDir: string;
  const FALLBACK = '/default/env-or-config-workspace';

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-settings-decision-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeDecisionApp(
    fallbackDecision?: Partial<import('../../storage/runtime-settings.js').DecisionRuntimeSettings>,
    opts?: { decisionWriteGuard?: import('hono').MiddlewareHandler },
  ) {
    const app = new Hono();
    const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    const onDecisionChange = vi.fn(async (_d: unknown) => {});
    app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
      settingsStore,
      fallbackWorkspace: FALLBACK,
      ...(fallbackDecision ? { fallbackDecision } : {}),
      onDecisionChange,
    }, opts ?? {}));
    return { app, settingsStore, onDecisionChange };
  }

  it('GET /decision — эффективные дефолты без runtime, isOverridden false', async () => {
    const { app } = makeDecisionApp();
    const res = await app.request('/api/v2/settings/decision');
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.isOverridden).toBe(false);
    expect(body.defaults).toEqual({
      enabled: false,
      provider: '',
      model: '',
      confidenceThreshold: 0.6,
      escalationProvider: '',
      escalationModel: '',
    });
    expect(body.decision).toEqual(body.defaults);
  });

  it('GET /decision — fallbackDecision из config перекрывает дефолты', async () => {
    const { app } = makeDecisionApp({ enabled: true, provider: 'routerai-decision' });
    const body: SettingsBody = (await (await app.request('/api/v2/settings/decision')).json()) as SettingsBody;
    expect(body.defaults.enabled).toBe(true);
    expect(body.defaults.provider).toBe('routerai-decision');
    // Незаданные поля — дефолты схемы.
    expect(body.defaults.confidenceThreshold).toBe(0.6);
    expect(body.defaults.escalationProvider).toBe('');
    expect(body.defaults.escalationModel).toBe('');
  });

  it('PUT /decision — сохраняет escalation-тир и применяет поверх дефолтов', async () => {
    const { app, settingsStore } = makeDecisionApp();
    const res = await app.request('/api/v2/settings/decision', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        decision: { escalationProvider: 'routerai-decision', escalationModel: 'clef' },
      }),
    });
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.decision.escalationProvider).toBe('routerai-decision');
    expect(body.decision.escalationModel).toBe('clef');
    expect(await settingsStore.getDecision()).toEqual({
      escalationProvider: 'routerai-decision',
      escalationModel: 'clef',
    });
  });

  it('PUT /decision — сохраняет патч, применяет поверх дефолтов, вызывает onDecisionChange', async () => {
    const { app, settingsStore, onDecisionChange } = makeDecisionApp();
    const res = await app.request('/api/v2/settings/decision', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: { enabled: true, model: 'clef-flash', confidenceThreshold: 0.75 } }),
    });
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.decision).toMatchObject({ enabled: true, model: 'clef-flash', confidenceThreshold: 0.75 });
    // Незаданные поля добраны дефолтами.
    expect(body.decision.provider).toBe('');
    expect(await settingsStore.getDecision()).toEqual({ enabled: true, model: 'clef-flash', confidenceThreshold: 0.75 });
    expect(onDecisionChange).toHaveBeenCalledOnce();

    const get: SettingsBody = (await (await app.request('/api/v2/settings/decision')).json()) as SettingsBody;
    expect(get.isOverridden).toBe(true);
    expect(get.decision.enabled).toBe(true);
  });

  it('PUT /decision — невалидные поля → 400 VALIDATION_ERROR', async () => {
    const { app, onDecisionChange } = makeDecisionApp();
    const invalidBodies = [
      { decision: 'nope' },
      { decision: { enabled: 'yes' } },
      { decision: { confidenceThreshold: -0.1 } },
      { decision: { confidenceThreshold: 1.5 } },
      { decision: { confidenceThreshold: 'high' } },
      { decision: { provider: 42 } },
      { decision: { model: false } },
      { decision: { escalationProvider: 42 } },
      { decision: { escalationModel: false } },
    ];
    for (const body of invalidBodies) {
      const res = await app.request('/api/v2/settings/decision', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as SettingsBody).error.code).toBe('VALIDATION_ERROR');
    }
    expect(onDecisionChange).not.toHaveBeenCalled();
  });

  it('DELETE /decision — сбрасывает к дефолтам и вызывает onDecisionChange', async () => {
    const { app, settingsStore, onDecisionChange } = makeDecisionApp();
    await app.request('/api/v2/settings/decision', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: { enabled: true } }),
    });
    const res = await app.request('/api/v2/settings/decision', { method: 'DELETE' });
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.status).toBe('restored');
    expect(body.isOverridden).toBe(false);
    expect(body.decision.enabled).toBe(false);
    expect(await settingsStore.getDecision()).toEqual({});
    expect(onDecisionChange).toHaveBeenCalledTimes(2);
  });

  it('decisionWriteGuard отклоняет PUT/DELETE, GET остаётся доступен', async () => {
    const deny: import('hono').MiddlewareHandler = async (c) =>
      c.json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403);
    const { app, settingsStore } = makeDecisionApp(undefined, { decisionWriteGuard: deny });

    expect((await app.request('/api/v2/settings/decision')).status).toBe(200);

    const put = await app.request('/api/v2/settings/decision', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: { enabled: true } }),
    });
    expect(put.status).toBe(403);
    expect(await settingsStore.getDecision()).toEqual({});

    const del = await app.request('/api/v2/settings/decision', { method: 'DELETE' });
    expect(del.status).toBe(403);
  });

  it('GET /decision/metrics — снимок метрик decision-слоя (requireAuth)', async () => {
    const { app } = makeDecisionApp();
    const res = await app.request('/api/v2/settings/decision/metrics');
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.metrics).toMatchObject({
      calls: expect.any(Number),
      handled: expect.any(Number),
      fallback: expect.any(Number),
      escalated: expect.any(Number),
      attempts: { primary: expect.any(Number), escalation: expect.any(Number) },
      rejected: {
        ok: expect.any(Number),
        low_confidence: expect.any(Number),
        invalid: expect.any(Number),
        no_answer: expect.any(Number),
        no_provider: expect.any(Number),
        error: expect.any(Number),
      },
      by_model: expect.any(Object),
    });
    expect(typeof body.ts).toBe('string');
  });

  it('DELETE /decision/metrics — сбрасывает накопители (decisionWriteGuard)', async () => {
    const { app } = makeDecisionApp();
    const res = await app.request('/api/v2/settings/decision/metrics', { method: 'DELETE' });
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.metrics.calls).toBe(0);
    expect(body.metrics.handled).toBe(0);
    expect(body.metrics.fallback).toBe(0);
    expect(body.metrics.escalated).toBe(0);
    expect(body.metrics.attempts).toEqual({ primary: 0, escalation: 0 });
    expect(body.metrics.rejected).toEqual({
      ok: 0,
      low_confidence: 0,
      invalid: 0,
      no_answer: 0,
      no_provider: 0,
      error: 0,
    });
    expect(body.metrics.by_model).toEqual({});
  });

  it('decisionWriteGuard отклоняет DELETE /decision/metrics, GET доступен', async () => {
    const deny: import('hono').MiddlewareHandler = async (c) =>
      c.json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403);
    const { app } = makeDecisionApp(undefined, { decisionWriteGuard: deny });

    expect((await app.request('/api/v2/settings/decision/metrics')).status).toBe(200);
    const del = await app.request('/api/v2/settings/decision/metrics', { method: 'DELETE' });
    expect(del.status).toBe(403);
  });
});
describe('Settings API Routes — egress (настраиваемая политика)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-settings-egress-'));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeEgressApp(extra: Partial<import('./settings.js').SettingsRoutesDeps> = {}) {
    const app = new Hono();
    const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
      settingsStore,
      fallbackWorkspace: '/default/egress-test-workspace',
      ...extra,
    }));
    const json = (method: string, path: string, body?: unknown) => app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { app, settingsStore, json };
  }

  it('mode=off принимается для egress.webhooks и отклоняется для tools/mcp', async () => {
    const { json } = makeEgressApp();
    const off = { mode: 'off', list: [], exceptions: [] };

    expect((await json('PUT', '/api/v2/settings/egress/webhooks', { policy: off })).status).toBe(200);
    expect((await json('PUT', '/api/v2/settings/egress/tools', { policy: off })).status).toBe(400);
    expect((await json('PUT', '/api/v2/settings/mcp-network-policy', { policy: off })).status).toBe(400);
  });

  it('невалидные записи политики → 400 VALIDATION_ERROR', async () => {
    const { json } = makeEgressApp();
    for (const rule of ['10.0.0.0/33', 'bad host', '']) {
      const res = await json('PUT', '/api/v2/settings/egress/tools', {
        policy: { mode: 'deny', list: [rule], exceptions: [] },
      });
      expect(res.status, rule || '(empty)').toBe(400);
      expect((await res.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    }
    const badException = await json('PUT', '/api/v2/settings/egress/tools', {
      policy: { mode: 'deny', list: [], exceptions: ['bad host'] },
    });
    expect(badException.status).toBe(400);
  });

  it('POST /egress/check не делает сетевой запрос и отдаёт matchedRule/addresses', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { json } = makeEgressApp();

    const res = await json('POST', '/api/v2/settings/egress/check', {
      scope: 'tools',
      url: 'https://10.0.0.5/x',
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      allowed: boolean;
      reason?: string;
      matchedRule?: string;
      addresses?: string[];
    };
    expect(body.allowed).toBe(false);
    expect(body.reason).toBeTruthy();
    expect(body.matchedRule).toBe('10.0.0.0/8');
    expect(body.addresses).toEqual(['10.0.0.5']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('live: смена политики в сторе видна следующему /egress/check без пересоздания app', async () => {
    const { json } = makeEgressApp();
    const check = async () => (await (await json('POST', '/api/v2/settings/egress/check', {
      scope: 'tools',
      url: 'https://93.184.216.34/x',
    })).json() as { allowed: boolean });

    expect((await check()).allowed).toBe(true);
    expect((await json('PUT', '/api/v2/settings/egress/tools', {
      policy: { mode: 'allow', list: ['93.184.216.34/32'], exceptions: [] },
    })).status).toBe(200);
    expect((await check()).allowed).toBe(true);

    expect((await json('PUT', '/api/v2/settings/egress/tools', {
      policy: { mode: 'deny', list: ['93.184.216.34/32'], exceptions: [] },
    })).status).toBe(200);
    expect((await check()).allowed).toBe(false);
  });

  it('аудит: PUT и DELETE пишут before/after, actor, scope', async () => {
    const audit = new MemorySecurityAuditRepository();
    const { json } = makeEgressApp({ securityAudit: audit });
    const policy = { mode: 'allow', list: ['10.0.0.0/8'], exceptions: [] };

    expect((await json('PUT', '/api/v2/settings/egress/tools', { policy })).status).toBe(200);
    expect((await json('DELETE', '/api/v2/settings/egress/tools')).status).toBe(200);

    const entries = await audit.list();
    expect(entries).toHaveLength(2);
    expect(entries[0]!.action).toBe('reset');
    expect(entries[0]!.scope).toBe('tools');
    expect(entries[0]!.actor).toBe('local');
    expect(entries[0]!.before).toEqual(policy);
    expect(entries[0]!.after).toBeNull();
    expect(entries[1]!.action).toBe('update');
    expect(entries[1]!.after).toEqual(policy);
  });

  it('ошибка аудита не ломает ответ PUT', async () => {
    const broken = {
      append: async () => { throw new Error('audit down'); },
      list: async () => [],
      clear: async () => 0,
    } as unknown as MemorySecurityAuditRepository;
    const { json } = makeEgressApp({ securityAudit: broken });

    const res = await json('PUT', '/api/v2/settings/egress/webhooks', {
      policy: { mode: 'deny', list: [], exceptions: [] },
    });
    expect(res.status).toBe(200);
  });
});

describe('Settings API Routes — default-model (явная пара provider+model)', () => {
  let tmpDir: string;
  const FALLBACK = '/fallback/workspace';
  const CONFIG_PAIR = { provider: 'openai', model: 'gpt-4o' };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-settings-default-model-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeApp(deps: Partial<Parameters<typeof createSettingsRoutes>[1]> = {}) {
    const app = new Hono();
    const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
      settingsStore,
      fallbackWorkspace: FALLBACK,
      ...deps,
    }));
    return { app, settingsStore };
  }

  function json(method: string, body?: unknown): RequestInit {
    return {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    };
  }

  it('GET без runtime и без config-fallback → { defaultModel: null, isOverridden: false, defaults: null }', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/settings/default-model');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ defaultModel: null, isOverridden: false, defaults: null });
  });

  it('GET отдаёт config-fallback, пока runtime не задан', async () => {
    const { app } = makeApp({ fallbackDefaultModel: CONFIG_PAIR });
    const res = await app.request('/api/v2/settings/default-model');
    expect(await res.json()).toEqual({
      defaultModel: null,
      isOverridden: false,
      defaults: CONFIG_PAIR,
    });
  });

  it('PUT сохраняет пару и переживает рестарт; GET показывает override', async () => {
    const { app } = makeApp({ fallbackDefaultModel: CONFIG_PAIR });
    const put = await app.request('/api/v2/settings/default-model', json('PUT', {
      provider: '  ollama  ',
      model: '  qwen3:8b  ',
    }));
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ defaultModel: { provider: 'ollama', model: 'qwen3:8b' } });

    const restarted = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await restarted.getDefaultModel()).toEqual({ provider: 'ollama', model: 'qwen3:8b' });

    const get = await app.request('/api/v2/settings/default-model');
    expect(await get.json()).toEqual({
      defaultModel: { provider: 'ollama', model: 'qwen3:8b' },
      isOverridden: true,
      defaults: CONFIG_PAIR,
    });
  });

  it('DELETE сбрасывает к config-fallback и снимает override', async () => {
    const { app, settingsStore } = makeApp({ fallbackDefaultModel: CONFIG_PAIR });
    await settingsStore.setDefaultModel({ provider: 'ollama', model: 'qwen3:8b' });

    const res = await app.request('/api/v2/settings/default-model', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'restored',
      defaultModel: CONFIG_PAIR,
      isOverridden: false,
      defaults: CONFIG_PAIR,
    });
    expect(await settingsStore.getDefaultModel()).toBeUndefined();
  });

  it('PUT с пустыми/отсутствующими provider или model → 400 VALIDATION_ERROR', async () => {
    const { app, settingsStore } = makeApp();
    for (const body of [{}, { provider: 'openai' }, { model: 'gpt-4o' }, { provider: '  ', model: 'x' }, { provider: 'x', model: '   ' }]) {
      const res = await app.request('/api/v2/settings/default-model', json('PUT', body));
      expect(res.status).toBe(400);
      const parsed = await res.json() as { error: { code: string } };
      expect(parsed.error.code).toBe('VALIDATION_ERROR');
    }
    expect(await settingsStore.getDefaultModel()).toBeUndefined();
  });

  it('PUT с невалидным телом (не JSON) → 400', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/settings/default-model', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    expect(res.status).toBe(400);
  });

  it('validateDefaultModel: строковый отказ → 400 с причиной, пара не сохраняется', async () => {
    const { app, settingsStore } = makeApp({
      validateDefaultModel: async () => 'провайдер "ghost" не найден',
    });
    const res = await app.request('/api/v2/settings/default-model', json('PUT', {
      provider: 'ghost',
      model: 'm1',
    }));
    expect(res.status).toBe(400);
    const parsed = await res.json() as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe('VALIDATION_ERROR');
    expect(parsed.error.message).toContain('ghost');
    expect(await settingsStore.getDefaultModel()).toBeUndefined();
  });

  it('validateDefaultModel: false → 400 generic; true → сохраняет и вызывает onDefaultModelChange', async () => {
    const changes: unknown[] = [];
    const { app } = makeApp({
      validateDefaultModel: async (pair) => pair.provider === 'openai',
      onDefaultModelChange: (pair) => { changes.push(pair); },
    });

    const bad = await app.request('/api/v2/settings/default-model', json('PUT', {
      provider: 'other',
      model: 'm1',
    }));
    expect(bad.status).toBe(400);

    const ok = await app.request('/api/v2/settings/default-model', json('PUT', {
      provider: 'openai',
      model: 'gpt-4o',
    }));
    expect(ok.status).toBe(200);
    expect(changes).toEqual([{ provider: 'openai', model: 'gpt-4o' }]);

    await app.request('/api/v2/settings/default-model', { method: 'DELETE' });
    expect(changes).toEqual([{ provider: 'openai', model: 'gpt-4o' }, null]);
  });
});

describe('Settings API Routes — каталог профилей исполнения (ADR-135)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-settings-execution-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /**
   * Config-уровень секции `execution` (база runtime-каталога).
   *
   * Профили `browser`/`browser-full` — **metadata без image/url** (браузерные
   * образы задаёт Helm, а не runtime-секция): именно они раньше ломали PUT
   * эффективного каталога с 400.
   */
  function baseExecution(): ResolvedExecutionConfig {
    return resolveExecutionConfig(
      {
        ...defaultConfig,
        execution: {
          mode: 'remote',
          remote: {
            ...defaultConfig.execution.remote,
            url: ['http://executor:8080'],
            defaultProfile: 'base',
            browserProfile: 'browser',
            browserProfiles: ['browser', 'browser-full'],
            profiles: {
              base: { url: ['http://base:8080'] },
              legacy: { url: ['http://legacy:8080'] },
              browser: { url: [], description: 'браузер' },
              'browser-full': { url: [], description: 'браузер (полный)' },
            },
          },
        },
      },
      {},
    );
  }

  function makeApp(opts?: { running?: ResolvedExecutionConfig }) {
    const app = new Hono();
    const settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    const base = baseExecution();
    const running = opts?.running ?? base;
    app.route('/api/v2/settings', createSettingsRoutes(createMockAuth(), {
      settingsStore,
      fallbackWorkspace: '/default/workspace',
      fallbackExecution: base,
      getRunningExecution: () => running,
    }));
    return { app, settingsStore, base, running };
  }

  function json(method: string, body?: unknown): RequestInit {
    return {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    };
  }

  it('GET без runtime → saved null, running = config-уровень, restartRequired false', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/settings/execution');
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.saved).toBeNull();
    expect(body.running.defaultProfile).toBe('base');
    expect(Object.keys(body.running.profiles).sort()).toEqual([
      'base',
      'browser',
      'browser-full',
      'legacy',
    ]);
    expect(body.restartRequired).toBe(false);
    expect(body.isOverridden).toBe(false);
    // Происхождение профилей: config-база (все — из config.yaml).
    expect(body.profileOrigins).toEqual({
      base: 'config',
      legacy: 'config',
      browser: 'config',
      'browser-full': 'config',
    });
  });

  it('GET: эффективный каталог несёт классы профилей (exec/browser)', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/settings/execution');
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.effective.profiles.base.class).toBe('exec');
    expect(body.effective.profiles.browser.class).toBe('browser');
    expect(body.effective.profiles['browser-full']?.class).toBe('browser');
  });

  it('PUT сохраняет runtime-каталог и требует рестарта (restartRequired true)', async () => {
    const { app, settingsStore } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      defaultProfile: 'p1',
      profiles: { p1: { image: 'img:p1' } },
    }));
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.saved.defaultProfile).toBe('p1');
    expect(body.restartRequired).toBe(true);
    expect(await settingsStore.getExecution()).toEqual({
      defaultProfile: 'p1',
      profiles: { p1: { image: 'img:p1' } },
    });
  });

  it('PUT принимает обёртку { execution: {...} }', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      execution: { profiles: { p1: { url: ['http://p1:8080'] } } },
    }));
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.saved.profiles.p1.url).toEqual(['http://p1:8080']);
  });

  it('PUT: неизвестное поле → 400, каталог не сохранён', async () => {
    const { app, settingsStore } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      profiles: { p1: { image: 'img:p1' } },
      unknownField: true,
    }));
    expect(res.status).toBe(400);
    const parsed = await res.json() as { error: { code: string } };
    expect(parsed.error.code).toBe('VALIDATION_ERROR');
    expect(await settingsStore.getExecution()).toBeUndefined();
  });

  it('PUT: defaultProfile не в каталоге → 400', async () => {
    const { app, settingsStore } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      defaultProfile: 'ghost',
      profiles: { p1: { image: 'img:p1' } },
    }));
    expect(res.status).toBe(400);
    const parsed = await res.json() as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe('VALIDATION_ERROR');
    expect(parsed.error.message).toContain('ghost');
    expect(await settingsStore.getExecution()).toBeUndefined();
  });

  it('PUT: browserProfile отсутствует в каталоге → 400', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      browserProfile: 'ghost',
      profiles: { p1: { image: 'img:p1' } },
    }));
    expect(res.status).toBe(400);
    const parsed = await res.json() as { error: { message: string } };
    expect(parsed.error.message).toContain('browserProfile');
  });

  it('PUT: browserProfile с классом exec → 400', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      browserProfile: 'b1',
      profiles: { b1: { image: 'img:b1', class: 'exec' } },
    }));
    expect(res.status).toBe(400);
    const parsed = await res.json() as { error: { message: string } };
    expect(parsed.error.message).toContain('browserProfile');
  });

  it('PUT: профиль без image и url → 400', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      profiles: { p1: { description: 'без адреса' } },
    }));
    expect(res.status).toBe(400);
    const parsed = await res.json() as { error: { message: string } };
    expect(parsed.error.message).toContain('image');
  });

  it('PUT: только один изменённый профиль (config-метаданные без image/url) → 200', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      profiles: { base: { url: ['http://base2:8080'] } },
    }));
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.saved.profiles.base.url).toEqual(['http://base2:8080']);
    // Config-профили сохранены (merge), metadata-профили — на месте.
    expect(Object.keys(body.effective.profiles).sort()).toEqual([
      'base',
      'browser',
      'browser-full',
      'legacy',
    ]);
    expect(body.profileOrigins.base).toBe('config');
  });

  it('PUT: runtime-профиль помечается как runtime (происхождение)', async () => {
    const { app } = makeApp();
    await app.request('/api/v2/settings/execution', json('PUT', {
      profiles: { p1: { image: 'img:p1' } },
    }));
    const res = await app.request('/api/v2/settings/execution');
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.profileOrigins.p1).toBe('runtime');
    expect(body.profileOrigins.legacy).toBe('config');
  });

  it('PUT: отключение config-профиля (disabledProfiles) и обратное включение', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      disabledProfiles: ['legacy'],
    }));
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(Object.keys(body.effective.profiles)).not.toContain('legacy');
    expect(body.effective.disabledProfiles).toEqual(['legacy']);
    expect(body.profileOrigins.legacy).toBeUndefined();

    // Обратное включение: имя убирается из disabledProfiles.
    await app.request('/api/v2/settings/execution', json('PUT', { disabledProfiles: [] }));
    const back = await app.request('/api/v2/settings/execution');
    const backBody: SettingsBody = (await back.json()) as SettingsBody;
    expect(Object.keys(backBody.effective.profiles)).toContain('legacy');
  });

  it('PUT: disabledProfiles с несуществующим именем → 400', async () => {
    const { app, settingsStore } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      disabledProfiles: ['ghost'],
    }));
    expect(res.status).toBe(400);
    const parsed = await res.json() as { error: { message: string } };
    expect(parsed.error.message).toContain('ghost');
    expect(await settingsStore.getExecution()).toBeUndefined();
  });

  it('PUT: disabledProfiles с runtime-именем → 400 (его удаляют из profiles)', async () => {
    const { app, settingsStore } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      profiles: { p1: { image: 'img:p1' } },
      disabledProfiles: ['p1'],
    }));
    expect(res.status).toBe(400);
    const parsed = await res.json() as { error: { message: string } };
    expect(parsed.error.message).toContain('p1');
    expect(await settingsStore.getExecution()).toBeUndefined();
  });

  it('PUT: отключение профиля по умолчанию / браузерного → 400', async () => {
    const { app } = makeApp();
    const def = await app.request('/api/v2/settings/execution', json('PUT', {
      disabledProfiles: ['base'],
    }));
    expect(def.status).toBe(400);
    const defBody = await def.json() as { error: { message: string } };
    expect(defBody.error.message).toContain('base');

    const browser = await app.request('/api/v2/settings/execution', json('PUT', {
      disabledProfiles: ['browser'],
    }));
    expect(browser.status).toBe(400);
    const browserBody = await browser.json() as { error: { message: string } };
    expect(browserBody.error.message).toContain('browser');
  });

  it('PUT: profileOrigins в теле игнорируется (не в схеме секции)', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/settings/execution', json('PUT', {
      profiles: { p1: { image: 'img:p1' } },
      profileOrigins: { p1: 'runtime' },
    }));
    expect(res.status).toBe(200);
  });

  it('DELETE сбрасывает runtime-слой (возврат к config-уровню)', async () => {
    const { app, settingsStore } = makeApp();
    await app.request('/api/v2/settings/execution', json('PUT', {
      profiles: { p1: { image: 'img:p1' } },
    }));
    const res = await app.request('/api/v2/settings/execution', { method: 'DELETE' });
    expect(res.status).toBe(200);
    const body: SettingsBody = (await res.json()) as SettingsBody;
    expect(body.saved).toBeNull();
    expect(body.isOverridden).toBe(false);
    expect(body.restartRequired).toBe(false);
    expect(await settingsStore.getExecution()).toBeUndefined();
  });
});
