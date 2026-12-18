import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeSettingsStore, mergeMcpNetworkPolicy, mergeEventsConfig, mergeDecisionConfig, mergePluginsConfig, mergeSecurityConfig, resolveAttachmentsSettings, createLiveAttachmentsSettings, mergeModalityModels, resolveContextWindowPolicy, createLiveContextWindowPolicy, resolveContextDefaults, createLiveContextDefaults, DEFAULT_CONTEXT_DEFAULTS, resolveStickyNotesLimits, createLiveStickyNotesLimits, DEFAULT_STICKY_NOTES_LIMITS, resolveInstructionsLimits, createLiveInstructionsLimits, DEFAULT_INSTRUCTIONS_LIMITS, resolveEffectiveInstructionsLimits, resolveSshMode, createLiveSshMode, SSH_MODE_ENV, resolveSessionOpsPerMinute, createLiveSessionOpsPerMinute, SESSION_OPS_PER_MINUTE_ENV, resolveSessionMaxAge, createLiveSessionMaxAge, SESSION_MAX_AGE_MINUTES_ENV, resolveBackgroundConfig, createLiveBackgroundSettings, DEFAULT_BACKGROUND_CONFIG, readExecutionRuntimeSettings } from './runtime-settings.js';
import { resolveExecutionMode, DEFAULT_SESSION_OPS_PER_MINUTE, DEFAULT_SESSION_MAX_AGE_MINUTES } from '@itphx/synth-shared/config';
import type { SecurityConfig, SynthConfig } from '@itphx/synth-shared/config';

describe('RuntimeSettingsStore.clear* (ADR-072 Ф2)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-runtime-settings-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Заполняет все runtime-поля, чтобы проверять изоляцию clear* друг от друга. */
  async function seedAll(store: RuntimeSettingsStore): Promise<void> {
    await store.setWorkspace('/ws');
    await store.setMcpSettings({ github: { default: { plan: true, act: true } } });
    await store.setLlmGatewaySettings({ enabled: true, inputMode: 'block' });
    await store.setSecuritySettings({ protectedPaths: { enabled: false }, askTimeoutMs: 1234 });
    await store.setToolsPolicy('consistency');
    await store.setMcpPolicy('available');
    await store.setToolsDisabled({ capabilities: ['web'], tools: ['git_read'] });
    await store.setMcpNetworkPolicy({ mode: 'allow', list: ['example.com'] });
  }

  it('clearWorkspace удаляет только workspace', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await seedAll(store);
    await store.clearWorkspace();

    const settings = await store.load();
    expect(settings.workspace).toBeUndefined();
    expect(settings.mcpServers?.github?.default).toEqual({ plan: true, act: true });
    expect(settings.llmGateway?.enabled).toBe(true);
    expect(settings.security?.askTimeoutMs).toBe(1234);
    expect(settings.toolsPolicy).toBe('consistency');
    expect(settings.mcpPolicy).toBe('available');
    expect(settings.toolsDisabled?.tools).toEqual(['git_read']);
    expect(settings.mcpNetworkPolicy?.mode).toBe('allow');
  });

  it('clearMcpSettings удаляет только mcpServers', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await seedAll(store);
    await store.clearMcpSettings();

    const settings = await store.load();
    expect(settings.mcpServers).toBeUndefined();
    expect(settings.workspace).toBe('/ws');
    expect(settings.toolsPolicy).toBe('consistency');
  });

  it('clearLlmGatewaySettings удаляет только llmGateway', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await seedAll(store);
    await store.clearLlmGatewaySettings();

    const settings = await store.load();
    expect(settings.llmGateway).toBeUndefined();
    expect(settings.workspace).toBe('/ws');
    expect(settings.security?.askTimeoutMs).toBe(1234);
  });

  it('clearSecuritySettings удаляет только security', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await seedAll(store);
    await store.clearSecuritySettings();

    const settings = await store.load();
    expect(settings.security).toBeUndefined();
    expect(settings.llmGateway?.enabled).toBe(true);
    expect(settings.workspace).toBe('/ws');
  });

  it('clearToolsPolicy удаляет только toolsPolicy', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await seedAll(store);
    await store.clearToolsPolicy();

    const settings = await store.load();
    expect(settings.toolsPolicy).toBeUndefined();
    expect(settings.mcpPolicy).toBe('available');
  });

  it('clearMcpPolicy удаляет только mcpPolicy', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await seedAll(store);
    await store.clearMcpPolicy();

    const settings = await store.load();
    expect(settings.mcpPolicy).toBeUndefined();
    expect(settings.toolsPolicy).toBe('consistency');
  });

  it('clearToolsDisabled удаляет только toolsDisabled', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await seedAll(store);
    await store.clearToolsDisabled();

    const settings = await store.load();
    expect(settings.toolsDisabled).toBeUndefined();
    expect(settings.mcpNetworkPolicy?.mode).toBe('allow');
  });

  it('clearMcpNetworkPolicy удаляет только mcpNetworkPolicy', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await seedAll(store);
    await store.clearMcpNetworkPolicy();

    const settings = await store.load();
    expect(settings.mcpNetworkPolicy).toBeUndefined();
    expect(settings.toolsDisabled?.tools).toEqual(['git_read']);
  });

  it('последовательный сброс всех полей оставляет пустой объект', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await seedAll(store);
    await store.clearWorkspace();
    await store.clearMcpSettings();
    await store.clearLlmGatewaySettings();
    await store.clearSecuritySettings();
    await store.clearToolsPolicy();
    await store.clearMcpPolicy();
    await store.clearToolsDisabled();
    await store.clearMcpNetworkPolicy();

    expect(await store.load()).toEqual({});
  });
});

describe('RuntimeSettingsStore.toolsMode (режим предъявления инструментов)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-runtime-settings-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('getToolsMode/getToolsModeThreshold/getToolsMaxLoaded возвращают undefined, если не заданы', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await store.getToolsMode()).toBeUndefined();
    expect(await store.getToolsModeThreshold()).toBeUndefined();
    expect(await store.getToolsMaxLoaded()).toBeUndefined();
  });

  it('set/get сохраняют значения и переживают рестарт', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setToolsMode('search');
    await store.setToolsModeThreshold(42);
    await store.setToolsMaxLoaded(7);

    expect(await store.getToolsMode()).toBe('search');
    expect(await store.getToolsModeThreshold()).toBe(42);
    expect(await store.getToolsMaxLoaded()).toBe(7);

    const restarted = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await restarted.getToolsMode()).toBe('search');
    expect(await restarted.getToolsModeThreshold()).toBe(42);
    expect(await restarted.getToolsMaxLoaded()).toBe(7);
  });

  it('clearToolsMode удаляет только toolsMode', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setToolsMode('direct');
    await store.setToolsModeThreshold(10);
    await store.setToolsMaxLoaded(5);
    await store.clearToolsMode();

    const settings = await store.load();
    expect(settings.toolsMode).toBeUndefined();
    expect(settings.toolsModeThreshold).toBe(10);
    expect(settings.toolsMaxLoaded).toBe(5);
  });

  it('clearToolsModeThreshold удаляет только toolsModeThreshold', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setToolsMode('direct');
    await store.setToolsModeThreshold(10);
    await store.setToolsMaxLoaded(5);
    await store.clearToolsModeThreshold();

    const settings = await store.load();
    expect(settings.toolsMode).toBe('direct');
    expect(settings.toolsModeThreshold).toBeUndefined();
    expect(settings.toolsMaxLoaded).toBe(5);
  });

  it('clearToolsMaxLoaded удаляет только toolsMaxLoaded', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setToolsMode('direct');
    await store.setToolsModeThreshold(10);
    await store.setToolsMaxLoaded(5);
    await store.clearToolsMaxLoaded();

    const settings = await store.load();
    expect(settings.toolsMode).toBe('direct');
    expect(settings.toolsModeThreshold).toBe(10);
    expect(settings.toolsMaxLoaded).toBeUndefined();
  });
});

describe('RuntimeSettingsStore.defaultAgent', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-runtime-settings-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('getDefaultAgent возвращает undefined, если не задан', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await store.getDefaultAgent()).toBeUndefined();
  });

  it('set/getDefaultAgent сохраняет и читает значение; переживает рестарт', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setDefaultAgent('assistant');
    expect(await store.getDefaultAgent()).toBe('assistant');

    const restarted = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await restarted.getDefaultAgent()).toBe('assistant');
  });

  it('clearDefaultAgent удаляет только defaultAgent', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setDefaultAgent('assistant');
    await store.setToolsPolicy('available');
    await store.clearDefaultAgent();

    const settings = await store.load();
    expect(settings.defaultAgent).toBeUndefined();
    expect(settings.toolsPolicy).toBe('available');
  });
});

describe('RuntimeSettingsStore.defaultModel', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-runtime-settings-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('getDefaultModel возвращает undefined, если не задана', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await store.getDefaultModel()).toBeUndefined();
  });

  it('set/getDefaultModel сохраняет пару provider+model; переживает рестарт', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setDefaultModel({ provider: 'openai', model: 'gpt-4o' });
    expect(await store.getDefaultModel()).toEqual({ provider: 'openai', model: 'gpt-4o' });

    const restarted = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await restarted.getDefaultModel()).toEqual({ provider: 'openai', model: 'gpt-4o' });
  });

  it('clearDefaultModel удаляет только defaultModel', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setDefaultModel({ provider: 'ollama', model: 'qwen3:8b' });
    await store.setDefaultAgent('assistant');
    await store.setToolsPolicy('available');
    await store.clearDefaultModel();

    const settings = await store.load();
    expect(settings.defaultModel).toBeUndefined();
    expect(settings.defaultAgent).toBe('assistant');
    expect(settings.toolsPolicy).toBe('available');
  });
});

describe('mergeMcpNetworkPolicy (ADR-071 §2.3.1)', () => {
  const config = { mode: 'deny' as const, list: ['10.0.0.0/8'] };
  const runtime = { mode: 'allow' as const, list: ['192.168.0.0/16'] };

  it('полная runtime-политика приоритетнее config', () => {
    expect(mergeMcpNetworkPolicy(config, runtime)).toEqual({ ...runtime, exceptions: [] });
  });

  it('при отсутствии runtime берётся config', () => {
    expect(mergeMcpNetworkPolicy(config, undefined)).toEqual({ ...config, exceptions: [] });
  });

  it('при отсутствии обоих — undefined (дефолт подставляет вызывающий)', () => {
    expect(mergeMcpNetworkPolicy(undefined, undefined)).toBeUndefined();
  });
});

describe('RuntimeSettingsStore.events (ADR-089)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-runtime-settings-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('getEvents возвращает {} без runtime-настроек', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await store.getEvents()).toEqual({});
  });

  it('set/getEvents сохраняет патч, переживает рестарт', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setEvents({ enabled: false, journalRetentionDays: 7, keyRateLimitPerMinute: 5 });
    const events = await store.getEvents();
    expect(events.enabled).toBe(false);
    expect(events.journalRetentionDays).toBe(7);
    expect(events.keyRateLimitPerMinute).toBe(5);

    const restarted = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect((await restarted.getEvents()).enabled).toBe(false);
  });

  it('clearEvents удаляет только events', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setEvents({ enabled: false });
    await store.setToolsPolicy('available');
    await store.clearEvents();

    const settings = await store.load();
    expect(settings.events).toBeUndefined();
    expect(settings.toolsPolicy).toBe('available');
  });
});

describe('mergeEventsConfig (ADR-089)', () => {
  const base = {
    enabled: false,
    defaultMode: 'ephemeral' as const,
    ephemeralTtl: '1h',
    journalRetentionDays: 5,
    allowedSources: ['telegram'],
    dedupStore: 'file' as const,
    unknownAgentTemplate: 'default-agent' as const,
    keyRateLimitPerMinute: 3,
    decisionRouting: false,
    autoBind: true,
    autoBindAgentTemplate: 'agent-a',
    identityMap: { 'chat:telegram:1': 'u-base' },
  };

  it('runtime поверх base: каждое заданное поле перекрывает base', () => {
    const merged = mergeEventsConfig(base, {
      enabled: true,
      defaultMode: 'bound',
      ephemeralTtl: '24h',
      journalRetentionDays: 30,
      allowedSources: [],
      unknownAgentTemplate: 'drop',
      keyRateLimitPerMinute: 0,
      decisionRouting: true,
      autoBind: false,
      autoBindAgentTemplate: 'agent-b',
      identityMap: { 'tg:2': 'u-runtime' },
    });
    expect(merged).toEqual({
      enabled: true,
      defaultMode: 'bound',
      ephemeralTtl: '24h',
      journalRetentionDays: 30,
      allowedSources: [],
      unknownAgentTemplate: 'drop',
      keyRateLimitPerMinute: 0,
      decisionRouting: true,
      autoBind: false,
      autoBindAgentTemplate: 'agent-b',
      identityMap: { 'tg:2': 'u-runtime' },
    });
  });

  it('при отсутствии runtime берётся base (dedupStore и прочие поля не теряются)', () => {
    expect(mergeEventsConfig(base, {})).toEqual({
      enabled: false,
      defaultMode: 'ephemeral',
      ephemeralTtl: '1h',
      journalRetentionDays: 5,
      allowedSources: ['telegram'],
      unknownAgentTemplate: 'default-agent',
      keyRateLimitPerMinute: 3,
      decisionRouting: false,
      autoBind: true,
      autoBindAgentTemplate: 'agent-a',
      identityMap: { 'chat:telegram:1': 'u-base' },
    });
  });

  it('при отсутствии обоих — дефолты', () => {
    expect(mergeEventsConfig(undefined, {})).toEqual({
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
  });
});

describe('RuntimeSettingsStore.decision (ADR-084)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-runtime-settings-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('getDecision возвращает {} без runtime-настроек', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await store.getDecision()).toEqual({});
  });

  it('set/getDecision сохраняет патч, переживает рестарт', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setDecision({ enabled: true, provider: 'routerai-decision', confidenceThreshold: 0.8 });
    const decision = await store.getDecision();
    expect(decision.enabled).toBe(true);
    expect(decision.provider).toBe('routerai-decision');
    expect(decision.confidenceThreshold).toBe(0.8);

    const restarted = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect((await restarted.getDecision()).enabled).toBe(true);
  });

  it('clearDecision удаляет только decision', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setDecision({ enabled: true });
    await store.setEvents({ enabled: false });
    await store.clearDecision();

    const settings = await store.load();
    expect(settings.decision).toBeUndefined();
    expect(settings.events).toEqual({ enabled: false });
  });
});

describe('mergeDecisionConfig (ADR-084)', () => {
  const base = {
    enabled: false,
    provider: '',
    model: '',
    confidenceThreshold: 0.6,
    escalationProvider: '',
    escalationModel: '',
  };

  it('runtime поверх base: каждое заданное поле перекрывает base', () => {
    const merged = mergeDecisionConfig(base, {
      enabled: true,
      provider: 'routerai-decision',
      model: 'clef-flash',
      confidenceThreshold: 0.9,
      escalationProvider: 'routerai-decision',
      escalationModel: 'clef',
    });
    expect(merged).toEqual({
      enabled: true,
      provider: 'routerai-decision',
      model: 'clef-flash',
      confidenceThreshold: 0.9,
      escalationProvider: 'routerai-decision',
      escalationModel: 'clef',
    });
  });

  it('при отсутствии runtime берётся base', () => {
    expect(mergeDecisionConfig(base, {})).toEqual(base);
  });

  it('при отсутствии обоих — дефолты схемы', () => {
    expect(mergeDecisionConfig(undefined, {})).toEqual({
      enabled: false,
      provider: '',
      model: '',
      confidenceThreshold: 0.6,
      escalationProvider: '',
      escalationModel: '',
    });
  });
});

describe('RuntimeSettingsStore.plugins (ADR-090)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-runtime-settings-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('getPlugins возвращает {} без runtime-настроек', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await store.getPlugins()).toEqual({});
  });

  it('set/getPlugins сохраняет патч и переживает рестарт', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setPlugins({
      registry: 'https://git.example.com/api/packages/itphx/npm',
      trustedRegistries: ['https://git.example.com/api/packages/itphx/npm'],
      enabled: false,
      runtimeInstall: 'allow',
      trustFloor: 'verified',
      promptBlockMaxChars: 8000,
    });

    const plugins = await store.getPlugins();
    expect(plugins.enabled).toBe(false);
    expect(plugins.runtimeInstall).toBe('allow');
    expect(plugins.trustFloor).toBe('verified');
    expect(plugins.promptBlockMaxChars).toBe(8000);
    expect(plugins.registry).toBe('https://git.example.com/api/packages/itphx/npm');
    expect(plugins.trustedRegistries).toEqual(['https://git.example.com/api/packages/itphx/npm']);

    const restarted = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect((await restarted.getPlugins()).promptBlockMaxChars).toBe(8000);
    expect((await restarted.getPlugins()).registry).toBe(
      'https://git.example.com/api/packages/itphx/npm',
    );
  });

  it('clearPlugins удаляет только plugins', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setPlugins({ enabled: false });
    await store.setMetrics({ enabled: true });
    await store.clearPlugins();

    const settings = await store.load();
    expect(settings.plugins).toBeUndefined();
    expect(settings.metrics).toEqual({ enabled: true });
  });
});

describe('mergePluginsConfig (ADR-090)', () => {
  const base = {
    registry: 'https://registry.npmjs.org',
    trustedRegistries: [] as string[],
    enabled: false,
    runtimeInstall: 'allow' as const,
    trustFloor: 'community' as const,
    scan: 'disabled' as const,
    allowlist: ['a'],
    denylist: ['b'],
    remoteAllowlist: ['c'],
    exactHostExceptions: '/etc/synth/base-hosts.txt',
    promptBlockMaxChars: 1000,
    executionEnabled: false,
    // ADR-090 (Ф3б): бюджет времени фильтра.
    llmFilterTimeoutMs: 1500,
    // ADR-090 (Ф5в): образные бандлы и управляемость.
    deployDir: '/opt/synth/plugins',
    deployTrust: 'trusted' as const,
    managedReadonly: true,
    // ADR-090 (WP-F): провайдер/модель эмбеддингов для `facade.embed`.
    embeddingProvider: 'ollama',
    embeddingModel: 'nomic-embed-text',
    // ADR-160: инстансный дефолт провайдера памяти.
    memory: { defaultProvider: 'synth-memory' },
    // Ф7: серверная политика плагинов в гибридном режиме.
    hybrid: { mode: 'off' as const, allow: [] },
  };

  it('runtime поверх base: каждое заданное поле перекрывает base', () => {
    expect(
      mergePluginsConfig(base, {
        registry: 'https://Git.Example.COM/api/packages/itphx/npm/',
        trustedRegistries: ['https://Git.Example.COM/api/packages/itphx/npm/'],
        enabled: true,
        runtimeInstall: 'deny',
        trustFloor: 'builtin',
        scan: 'enabled',
        allowlist: [],
        denylist: [],
        remoteAllowlist: [],
        exactHostExceptions: '/etc/synth/runtime-hosts.txt',
        promptBlockMaxChars: 8000,
        // ADR-090 (WP-F): провайдер/модель эмбеддингов перекрываются runtime.
        embeddingProvider: 'openai',
        embeddingModel: 'text-embedding-3-small',
      }),
    ).toEqual({
      registry: 'https://git.example.com/api/packages/itphx/npm',
      trustedRegistries: ['https://git.example.com/api/packages/itphx/npm'],
      enabled: true,
      runtimeInstall: 'deny',
      trustFloor: 'builtin',
      scan: 'enabled',
      allowlist: [],
      denylist: [],
      remoteAllowlist: [],
      exactHostExceptions: '/etc/synth/runtime-hosts.txt',
      promptBlockMaxChars: 8000,
      executionEnabled: false,
      llmFilterTimeoutMs: 1500,
      // Ф5в: ключи managed deploy-time наследуются из base (не перекрыты runtime).
      deployDir: '/opt/synth/plugins',
      deployTrust: 'trusted',
      managedReadonly: true,
      // ADR-090 (WP-F): провайдер/модель эмбеддингов — из runtime.
      embeddingProvider: 'openai',
      embeddingModel: 'text-embedding-3-small',
      // ADR-160: инстансный дефолт провайдера памяти наследуется из base.
      memory: { defaultProvider: 'synth-memory' },
      // Ф7: серверная политика плагинов наследуется из base.
      hybrid: { mode: 'off', allow: [] },
    });
  });

  it('частичный runtime: незаданные поля берутся из base', () => {
    expect(mergePluginsConfig(base, { enabled: true, promptBlockMaxChars: 2000 })).toEqual({
      ...base,
      enabled: true,
      promptBlockMaxChars: 2000,
    });
  });

  it('при отсутствии runtime берётся base', () => {
    expect(mergePluginsConfig(base, {})).toEqual(base);
  });

  it('trustedRegistries: runtime-список заменяет дефолтный целиком', () => {
    const merged = mergePluginsConfig(undefined, {
      trustedRegistries: ['https://example.com/npm'],
    });
    expect(merged.trustedRegistries).toEqual(['https://example.com/npm']);
  });

  it('при отсутствии обоих — дефолты схемы', () => {
    expect(mergePluginsConfig(undefined, {})).toEqual({
      registry: 'https://registry.npmjs.org',
      // ADR-161: дефолт доверенных реестров — наш Gitea npm.
      trustedRegistries: ['https://git.itphx.ru/api/packages/itphx/npm'],
      enabled: true,
      runtimeInstall: 'deny',
      trustFloor: 'trusted',
      scan: 'enabled',
      allowlist: [],
      denylist: [],
      remoteAllowlist: [],
      exactHostExceptions: '',
      promptBlockMaxChars: 4000,
      executionEnabled: false,
      llmFilterTimeoutMs: 1000,
      // Ф5в: дефолты managed deploy-time из схемы (конвенциональный путь
      // образа; env его перекрывает, config.yaml — тоже).
      deployDir: '/opt/synth/plugins',
      deployTrust: 'trusted',
      managedReadonly: true,
      // ADR-090 (WP-F): дефолты схемы — эмбеддинги не сконфигурированы.
      embeddingProvider: '',
      embeddingModel: '',
      // ADR-160: дефолт схемы — провайдер памяти не задан.
      memory: { defaultProvider: '' },
      // Ф7: серверная политика плагинов — дефолт схемы (сервер не ограничивает).
      hybrid: { mode: 'off', allow: [] },
    });
  });

  it('executionEnabled: runtime перекрывает config (приоритет runtime > config)', () => {
    // config разрешает исполнение кода, runtime запрещает — побеждает runtime.
    expect(mergePluginsConfig({ ...base, executionEnabled: true }, { executionEnabled: false }))
      .toMatchObject({ executionEnabled: false });
    // config запрещает, runtime разрешает — побеждает runtime.
    expect(mergePluginsConfig(base, { executionEnabled: true })).toMatchObject({
      executionEnabled: true,
    });
    // runtime не задал — берётся значение config.
    expect(mergePluginsConfig({ ...base, executionEnabled: true }, {})).toMatchObject({
      executionEnabled: true,
    });
    // Ни config, ни runtime — дефолт `false` (исполнение кода выключено).
    expect(mergePluginsConfig(undefined, {})).toMatchObject({ executionEnabled: false });
  });

  it('llmFilterTimeoutMs (Ф3б): runtime перекрывает config, иначе дефолт схемы', () => {
    expect(mergePluginsConfig(base, { llmFilterTimeoutMs: 250 })).toMatchObject({
      llmFilterTimeoutMs: 250,
    });
    expect(mergePluginsConfig(base, {})).toMatchObject({ llmFilterTimeoutMs: 1500 });
    expect(mergePluginsConfig(undefined, {})).toMatchObject({ llmFilterTimeoutMs: 1000 });
  });
});

describe('RuntimeSettingsStore.attachments (ADR-115)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-runtime-settings-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('getAttachments возвращает {} без runtime-настроек', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await store.getAttachments()).toEqual({});
  });

  it('set/getAttachments сохраняет патч и переживает рестарт', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setAttachments({ enabled: false, gcDays: 0, modalities: { video: false } as never });

    const saved = await store.getAttachments();
    expect(saved.enabled).toBe(false);
    expect(saved.gcDays).toBe(0);
    expect(saved.modalities).toEqual({ video: false });

    const restarted = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect((await restarted.getAttachments()).enabled).toBe(false);
  });

  it('clearAttachments удаляет только attachments', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setAttachments({ enabled: false });
    await store.setMetrics({ enabled: true });
    await store.clearAttachments();

    const settings = await store.load();
    expect(settings.attachments).toBeUndefined();
    expect(settings.metrics).toEqual({ enabled: true });
  });
});

describe('resolveAttachmentsSettings (ADR-115)', () => {
  it('дефолты схемы, если не задано ничего', () => {
    const resolved = resolveAttachmentsSettings({ env: {} });
    expect(resolved.source).toBe('default');
    expect(resolved.envLocked).toEqual([]);
    expect(resolved.effective).toEqual({
      enabled: true,
      modalities: { image: true, pdf: true, audio: true, video: true },
      maxBytesPerFile: 100 * 1024 * 1024,
      maxFilesPerMessage: 10,
      maxBytesPerSession: 1024 * 1024 * 1024,
      allowedMimePrefixes: ['image/', 'audio/', 'video/', 'application/pdf', 'text/'],
      workspaceFallback: true,
      // ADR-115: назначений aux-моделей нет — обработка не настроена.
      modalityModels: {},
      gcDays: 30,
      // ADR-115: сжатие/миниатюры/chunked-загрузка — дефолты схемы.
      compression: {
        enabled: true,
        image: { enabled: true, maxSidePx: 2048, quality: 85, minBytes: 1024 * 1024 },
        video: {
          enabled: true,
          maxHeightPx: 720,
          bitrateKbps: 2000,
          audioBitrateKbps: 96,
          minBytes: 8 * 1024 * 1024,
        },
        audio: {
          enabled: true,
          bitrateKbps: 64,
          channels: 1,
          sampleRateHz: 16000,
          minBytes: 4 * 1024 * 1024,
        },
      },
      thumbnail: { enabled: true, maxWidthPx: 512 },
      maxChunkBytes: 8 * 1024 * 1024,
      maxActiveUploadsPerSession: 16,
      maxActiveUploads: 256,
      // Квота staging-загрузок на владельца (находка аудита раунда 4 §7).
      maxStagingBytesPerOwner: 1024 * 1024 * 1024,
      maxStagingObjectsPerOwner: 500,
    });
  });

  it('config: источник config, вложенные modalities мёржатся с дефолтами', () => {
    const resolved = resolveAttachmentsSettings({
      config: { enabled: false, maxBytesPerFile: 1024, modalities: { video: false } as never },
      env: {},
    });
    expect(resolved.source).toBe('config');
    expect(resolved.effective.enabled).toBe(false);
    expect(resolved.effective.maxBytesPerFile).toBe(1024);
    // Незаданные семейства — из дефолтов схемы.
    expect(resolved.effective.modalities).toEqual({
      image: true,
      pdf: true,
      audio: true,
      video: false,
    });
  });

  it('runtime перекрывает config, незаданные поля остаются из config', () => {
    const resolved = resolveAttachmentsSettings({
      config: { enabled: false, maxFilesPerMessage: 5, modalities: { image: false } as never },
      runtime: { gcDays: 7, modalities: { audio: false } as never },
      env: {},
    });
    expect(resolved.source).toBe('runtime');
    expect(resolved.effective.enabled).toBe(false);
    expect(resolved.effective.maxFilesPerMessage).toBe(5);
    expect(resolved.effective.gcDays).toBe(7);
    // Вложенный merge: выключенное в config семейство остаётся выключенным.
    expect(resolved.effective.modalities).toEqual({
      image: false,
      pdf: true,
      audio: false,
      video: true,
    });
  });

  it('env приоритетнее runtime и config; поля попадают в envLocked', () => {
    const resolved = resolveAttachmentsSettings({
      config: { enabled: true },
      runtime: { enabled: true, gcDays: 7 },
      env: { SYNTH_ATTACHMENTS_ENABLED: 'false', SYNTH_ATTACHMENTS_GC_DAYS: '0' },
    });
    expect(resolved.source).toBe('env');
    expect(resolved.effective.enabled).toBe(false);
    expect(resolved.effective.gcDays).toBe(0);
    expect(resolved.envLocked).toEqual(['enabled', 'gcDays']);
  });

  it('env: пределы числа активных chunked-загрузок — source=env, оба ключа в envLocked', () => {
    const resolved = resolveAttachmentsSettings({
      // runtime пытается перекрыть глобальный предел — env приоритетнее.
      runtime: { maxActiveUploads: 10 },
      env: {
        SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS_PER_SESSION: '4',
        SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS: '32',
      },
    });
    expect(resolved.source).toBe('env');
    expect(resolved.effective.maxActiveUploadsPerSession).toBe(4);
    expect(resolved.effective.maxActiveUploads).toBe(32);
    expect(resolved.envLocked).toEqual(['maxActiveUploadsPerSession', 'maxActiveUploads']);
  });

  it('env: квота staging-загрузок — source=env, `0` = без ограничения', () => {
    const resolved = resolveAttachmentsSettings({
      config: { maxStagingObjectsPerOwner: 7 },
      env: {
        SYNTH_ATTACHMENTS_MAX_STAGING_BYTES_PER_OWNER: '0',
        SYNTH_ATTACHMENTS_MAX_STAGING_OBJECTS_PER_OWNER: '20',
      },
    });
    expect(resolved.source).toBe('env');
    // `0` — валидное значение (без ограничения), а не «не задано».
    expect(resolved.effective.maxStagingBytesPerOwner).toBe(0);
    expect(resolved.effective.maxStagingObjectsPerOwner).toBe(20);
    expect(resolved.envLocked).toEqual([
      'maxStagingBytesPerOwner',
      'maxStagingObjectsPerOwner',
    ]);
  });

  it('config: квота staging-загрузок без env/runtime берётся из config.yaml', () => {
    const resolved = resolveAttachmentsSettings({
      config: { maxStagingBytesPerOwner: 4096, maxStagingObjectsPerOwner: 0 },
      env: {},
    });
    expect(resolved.source).toBe('config');
    expect(resolved.effective.maxStagingBytesPerOwner).toBe(4096);
    expect(resolved.effective.maxStagingObjectsPerOwner).toBe(0);
  });

  it('env модульности: csv перечисляет включённые семейства', () => {
    const resolved = resolveAttachmentsSettings({
      env: { SYNTH_ATTACHMENTS_MODALITIES: 'image,pdf' },
    });
    expect(resolved.source).toBe('env');
    expect(resolved.effective.modalities).toEqual({
      image: true,
      pdf: true,
      audio: false,
      video: false,
    });
    expect(resolved.envLocked).toEqual(['modalities']);
  });

  it('невалидные env-значения игнорируются (без блокировки поля)', () => {
    const resolved = resolveAttachmentsSettings({
      config: { gcDays: 5 },
      env: {
        SYNTH_ATTACHMENTS_ENABLED: 'maybe',
        SYNTH_ATTACHMENTS_GC_DAYS: '-1',
        SYNTH_ATTACHMENTS_MODALITIES: 'telepathy',
      },
    });
    expect(resolved.source).toBe('config');
    expect(resolved.effective.enabled).toBe(true);
    expect(resolved.effective.gcDays).toBe(5);
    expect(resolved.envLocked).toEqual([]);
  });

  it('envLocked-поле не перекрывается runtime', () => {
    const resolved = resolveAttachmentsSettings({
      runtime: { enabled: true },
      env: { SYNTH_ATTACHMENTS_ENABLED: 'false' },
    });
    expect(resolved.effective.enabled).toBe(false);
    expect(resolved.envLocked).toEqual(['enabled']);
  });

  it('workspaceFallback из env/config', () => {
    expect(
      resolveAttachmentsSettings({ env: { SYNTH_ATTACHMENTS_WORKSPACE_FALLBACK: '0' } })
        .effective.workspaceFallback,
    ).toBe(false);
    expect(
      resolveAttachmentsSettings({ config: { workspaceFallback: false }, env: {} })
        .effective.workspaceFallback,
    ).toBe(false);
  });
});

describe('resolveAttachmentsSettings: modalityModels (ADR-115)', () => {
  it('config: назначения из config.yaml попадают в эффективные настройки', () => {
    const resolved = resolveAttachmentsSettings({
      config: {
        modalityModels: {
          image: { provider: 'openai', model: 'gpt-4o' },
          pdf: { provider: 'anthropic', model: 'claude-sonnet-4' },
        },
      },
      env: {},
    });
    expect(resolved.source).toBe('config');
    expect(resolved.effective.modalityModels).toEqual({
      image: { provider: 'openai', model: 'gpt-4o' },
      pdf: { provider: 'anthropic', model: 'claude-sonnet-4' },
    });
  });

  it('runtime дополняет config по семействам (разные модальности)', () => {
    const resolved = resolveAttachmentsSettings({
      config: { modalityModels: { image: { provider: 'openai', model: 'gpt-4o' } } },
      runtime: { modalityModels: { audio: { provider: 'local', model: 'whisper' } } },
      env: {},
    });
    expect(resolved.source).toBe('runtime');
    expect(resolved.effective.modalityModels).toEqual({
      image: { provider: 'openai', model: 'gpt-4o' },
      audio: { provider: 'local', model: 'whisper' },
    });
  });

  it('runtime перекрывает одну модальность, не трогая остальные', () => {
    const resolved = resolveAttachmentsSettings({
      config: {
        modalityModels: {
          image: { provider: 'openai', model: 'gpt-4o' },
          pdf: { provider: 'anthropic', model: 'claude-sonnet-4' },
        },
      },
      runtime: { modalityModels: { image: { provider: 'local', model: 'llava' } } },
      env: {},
    });
    expect(resolved.effective.modalityModels).toEqual({
      image: { provider: 'local', model: 'llava' },
      pdf: { provider: 'anthropic', model: 'claude-sonnet-4' },
    });
  });

  it('null в runtime снимает запись семейства (в т.ч. заданную в config)', () => {
    const resolved = resolveAttachmentsSettings({
      config: {
        modalityModels: {
          image: { provider: 'openai', model: 'gpt-4o' },
          pdf: { provider: 'anthropic', model: 'claude-sonnet-4' },
        },
      },
      runtime: { modalityModels: { image: null } },
      env: {},
    });
    expect(resolved.effective.modalityModels).toEqual({
      pdf: { provider: 'anthropic', model: 'claude-sonnet-4' },
    });
  });

  it('невалидная ссылка в config игнорируется, в runtime — снимает запись', () => {
    expect(
      resolveAttachmentsSettings({
        config: { modalityModels: { image: { provider: '', model: 'gpt-4o' } } },
        env: {},
      }).effective.modalityModels,
    ).toEqual({});
    expect(
      resolveAttachmentsSettings({
        config: { modalityModels: { image: { provider: 'openai', model: 'gpt-4o' } } },
        runtime: { modalityModels: { image: { provider: ' ', model: '' } } },
        env: {},
      }).effective.modalityModels,
    ).toEqual({});
  });

  it('mergeModalityModels: порядок ключей канонический (стабильное сравнение секций)', () => {
    const merged = mergeModalityModels(
      { video: { provider: 'v', model: 'm' }, image: { provider: 'i', model: 'm' } },
      undefined,
    );
    expect(Object.keys(merged)).toEqual(['image', 'video']);
  });
});

describe('resolveAttachmentsSettings: compression/thumbnail/maxChunkBytes (ADR-115)', () => {
  it('config: частичное сжатие мёржится с дефолтами по семействам', () => {
    const resolved = resolveAttachmentsSettings({
      config: {
        compression: { image: { maxSidePx: 1600 }, video: { enabled: false } },
        thumbnail: { maxWidthPx: 256 },
        maxChunkBytes: 4 * 1024 * 1024,
      },
      env: {},
    });
    expect(resolved.source).toBe('config');
    expect(resolved.effective.compression.enabled).toBe(true);
    expect(resolved.effective.compression.image).toEqual({
      enabled: true,
      maxSidePx: 1600,
      quality: 85,
      minBytes: 1024 * 1024,
    });
    expect(resolved.effective.compression.video).toEqual({
      enabled: false,
      maxHeightPx: 720,
      bitrateKbps: 2000,
      audioBitrateKbps: 96,
      minBytes: 8 * 1024 * 1024,
    });
    expect(resolved.effective.compression.audio.bitrateKbps).toBe(64);
    expect(resolved.effective.thumbnail).toEqual({ enabled: true, maxWidthPx: 256 });
    expect(resolved.effective.maxChunkBytes).toBe(4 * 1024 * 1024);
  });

  it('частичный runtime-патч (только image.maxSidePx) сохраняет остальное из базы', () => {
    const resolved = resolveAttachmentsSettings({
      config: {
        compression: { image: { quality: 60 } },
        thumbnail: { maxWidthPx: 128 },
      },
      runtime: { compression: { image: { maxSidePx: 1024 } } },
      env: {},
    });
    expect(resolved.source).toBe('runtime');
    expect(resolved.effective.compression.image).toEqual({
      enabled: true,
      // из runtime
      maxSidePx: 1024,
      // из config.yaml
      quality: 60,
      // из дефолта схемы
      minBytes: 1024 * 1024,
    });
    // Семейства и миниатюры патч не трогал — база сохранилась.
    expect(resolved.effective.compression.video.maxHeightPx).toBe(720);
    expect(resolved.effective.compression.audio.sampleRateHz).toBe(16000);
    expect(resolved.effective.thumbnail).toEqual({ enabled: true, maxWidthPx: 128 });
  });

  it('runtime перекрывает мастер-флаг и семейство, не трогая прочие поля', () => {
    const resolved = resolveAttachmentsSettings({
      config: { compression: { enabled: true, audio: { channels: 2 } } },
      runtime: {
        compression: { enabled: false, video: { bitrateKbps: 8000 } },
        thumbnail: { enabled: false },
      },
      env: {},
    });
    expect(resolved.effective.compression.enabled).toBe(false);
    expect(resolved.effective.compression.video.bitrateKbps).toBe(8000);
    expect(resolved.effective.compression.video.maxHeightPx).toBe(720);
    expect(resolved.effective.compression.audio.channels).toBe(2);
    expect(resolved.effective.thumbnail).toEqual({ enabled: false, maxWidthPx: 512 });
  });

  it('maxChunkBytes: env приоритетнее runtime и config, попадает в envLocked', () => {
    const resolved = resolveAttachmentsSettings({
      config: { maxChunkBytes: 4 * 1024 * 1024 },
      runtime: { maxChunkBytes: 2 * 1024 * 1024 },
      env: { SYNTH_ATTACHMENTS_MAX_CHUNK_BYTES: '1048576' },
    });
    expect(resolved.source).toBe('env');
    expect(resolved.effective.maxChunkBytes).toBe(1024 * 1024);
    expect(resolved.envLocked).toEqual(['maxChunkBytes']);
  });

  it('maxChunkBytes: env ниже 1024 игнорируется (fail-soft), runtime сохраняется', () => {
    const resolved = resolveAttachmentsSettings({
      runtime: { maxChunkBytes: 2 * 1024 * 1024 },
      env: { SYNTH_ATTACHMENTS_MAX_CHUNK_BYTES: '512' },
    });
    expect(resolved.source).toBe('runtime');
    expect(resolved.effective.maxChunkBytes).toBe(2 * 1024 * 1024);
    expect(resolved.envLocked).toEqual([]);
  });

  it('envLocked-поле maxChunkBytes не перекрывается runtime', () => {
    const resolved = resolveAttachmentsSettings({
      runtime: { maxChunkBytes: 2 * 1024 * 1024 },
      env: { SYNTH_ATTACHMENTS_MAX_CHUNK_BYTES: '1048576' },
    });
    expect(resolved.effective.maxChunkBytes).toBe(1024 * 1024);
  });

  it('сжатие/миниатюры env не имеют: runtime применяется свободно', () => {
    const resolved = resolveAttachmentsSettings({
      runtime: { compression: { image: { quality: 50 } }, thumbnail: { maxWidthPx: 320 } },
      env: {},
    });
    expect(resolved.source).toBe('runtime');
    expect(resolved.effective.compression.image.quality).toBe(50);
    expect(resolved.effective.thumbnail.maxWidthPx).toBe(320);
    expect(resolved.envLocked).toEqual([]);
  });
});

describe('createLiveAttachmentsSettings (ADR-115)', () => {
  it('setRuntime применяется к getConfig сразу', () => {
    const live = createLiveAttachmentsSettings({ env: {} });
    expect(live.getConfig().enabled).toBe(true);

    live.setRuntime({
      enabled: false,
      modalities: { video: false } as never,
      modalityModels: { image: { provider: 'openai', model: 'gpt-4o' } },
    });
    expect(live.getConfig().enabled).toBe(false);
    expect(live.getConfig().modalities.video).toBe(false);
    expect(live.getConfig().modalityModels).toEqual({ image: { provider: 'openai', model: 'gpt-4o' } });
    expect(live.resolve().source).toBe('runtime');

    // Сброс runtime — возврат к config/default (в т.ч. снятие aux-моделей).
    live.setRuntime({});
    expect(live.getConfig().enabled).toBe(true);
    expect(live.getConfig().modalityModels).toEqual({});
    expect(live.resolve().source).toBe('default');
  });

  it('env приоритетнее runtime и в живом состоянии', () => {
    const live = createLiveAttachmentsSettings({
      env: { SYNTH_ATTACHMENTS_ENABLED: 'false' },
    });
    live.setRuntime({ enabled: true });
    expect(live.getConfig().enabled).toBe(false);
    expect(live.resolve().envLocked).toEqual(['enabled']);
  });
});

describe('resolveContextWindowPolicy (context.windowPolicy)', () => {
  it('приоритет: env > runtime > config > default (warn)', () => {
    expect(resolveContextWindowPolicy(undefined, undefined, {}).value).toBe('warn');
    expect(resolveContextWindowPolicy(undefined, undefined, {}).source).toBe('default');

    expect(resolveContextWindowPolicy('off', undefined, {}).value).toBe('off');
    expect(resolveContextWindowPolicy('off', undefined, {}).source).toBe('config');

    expect(resolveContextWindowPolicy('off', 'enforce', {}).value).toBe('enforce');
    expect(resolveContextWindowPolicy('off', 'enforce', {}).source).toBe('runtime');

    const env = resolveContextWindowPolicy('off', 'enforce', {
      SYNTH_CONTEXT_WINDOW_POLICY: 'warn',
    });
    expect(env.value).toBe('warn');
    expect(env.source).toBe('env');
    expect(env.envLocked).toBe(true);
  });

  it('невалидное env-значение игнорируется (fail-soft) и не фиксирует политику', () => {
    const resolved = resolveContextWindowPolicy(undefined, undefined, {
      SYNTH_CONTEXT_WINDOW_POLICY: 'strict',
    });
    expect(resolved.value).toBe('warn');
    expect(resolved.source).toBe('default');
    expect(resolved.envLocked).toBe(false);
  });

  it('живое состояние: setRuntime применяется сразу, env приоритетнее', () => {
    const live = createLiveContextWindowPolicy({ config: 'warn', env: {} });
    expect(live.getPolicy()).toBe('warn');
    live.setRuntime('enforce');
    expect(live.getPolicy()).toBe('enforce');
    expect(live.resolve().source).toBe('runtime');
    live.setRuntime(undefined);
    expect(live.getPolicy()).toBe('warn');

    const locked = createLiveContextWindowPolicy({
      env: { SYNTH_CONTEXT_WINDOW_POLICY: 'off' },
    });
    locked.setRuntime('enforce');
    expect(locked.getPolicy()).toBe('off');
    expect(locked.resolve().envLocked).toBe(true);
  });
});

describe('resolveContextDefaults (context.defaults)', () => {
  it('ранее отсутствовало → дефолты схемы совпадают с прежними литералами', () => {
    const resolved = resolveContextDefaults(undefined, undefined);
    expect(resolved.source).toBe('default');
    expect(resolved.defaultsSource).toBe('default');
    expect(resolved.value).toEqual({
      contextOptimization: 'compaction',
      summarizationEnabled: true,
      summarizationTriggerMode: 'messages',
      summarizeAfterN: 10,
      summarizeTokenThreshold: 50,
      summarizationHeadMessages: 2,
      summarizationTailMessages: 3,
      summarizationKeepTokens: 5000,
      compactionKeepTokens: 15000,
      compactionTokenThreshold: 85,
      slidingWindowMode: 'messages',
      slidingWindowMessageLimit: 10,
      slidingWindowTokenThreshold: 80,
    });
    expect(DEFAULT_CONTEXT_DEFAULTS).toEqual(resolved.value);
  });

  it('приоритет: runtime > config > default, патч runtime мёржится поверх config', () => {
    const config = { contextOptimization: 'sliding_window' as const, slidingWindowMessageLimit: 20 };
    const runtime = { contextOptimization: 'summarization' as const };

    const fromConfig = resolveContextDefaults(config, undefined);
    expect(fromConfig.source).toBe('config');
    expect(fromConfig.defaultsSource).toBe('config');
    expect(fromConfig.value.contextOptimization).toBe('sliding_window');
    expect(fromConfig.value.slidingWindowMessageLimit).toBe(20);

    const fromRuntime = resolveContextDefaults(config, runtime);
    expect(fromRuntime.source).toBe('runtime');
    expect(fromRuntime.defaultsSource).toBe('config');
    // runtime перекрыл только своё поле, config остальное сохранил.
    expect(fromRuntime.value.contextOptimization).toBe('summarization');
    expect(fromRuntime.value.slidingWindowMessageLimit).toBe(20);
    expect(fromRuntime.value.summarizeAfterN).toBe(10);
  });

  it('живое состояние: setRuntime применяется сразу, сброс возвращает config/default', () => {
    const live = createLiveContextDefaults({
      config: { slidingWindowMessageLimit: 25 },
    });
    expect(live.getDefaults().slidingWindowMessageLimit).toBe(25);
    expect(live.resolve().source).toBe('config');

    live.setRuntime({ slidingWindowMode: 'tokens' });
    expect(live.getDefaults().slidingWindowMode).toBe('tokens');
    expect(live.getDefaults().slidingWindowMessageLimit).toBe(25);
    expect(live.resolve().source).toBe('runtime');
    expect(live.getRuntime()).toEqual({ slidingWindowMode: 'tokens' });

    live.setRuntime(undefined);
    expect(live.getDefaults().slidingWindowMode).toBe('messages');
    expect(live.resolve().source).toBe('config');
  });

  it('runtime-хранилище: get/set/clear contextDefaults', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-context-defaults-store-'));
    try {
      const store = new RuntimeSettingsStore({ dataDir: dir });
      expect(await store.getContextDefaults()).toBeUndefined();
      await store.setContextDefaults({ summarizeAfterN: 3 });
      expect(await store.getContextDefaults()).toEqual({ summarizeAfterN: 3 });
      await store.clearContextDefaults();
      expect(await store.getContextDefaults()).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveStickyNotesLimits (context.stickyNotes)', () => {
  it('ранее отсутствовало → дефолты схемы 50/2000', () => {
    const resolved = resolveStickyNotesLimits(undefined, undefined);
    expect(resolved.source).toBe('default');
    expect(resolved.defaultsSource).toBe('default');
    expect(resolved.value).toEqual({ maxCount: 50, maxChars: 2000 });
    expect(DEFAULT_STICKY_NOTES_LIMITS).toEqual(resolved.value);
  });

  it('приоритет: runtime > config > default, runtime-патч мёржится поверх config', () => {
    const config = { maxCount: 10, maxChars: 500 };

    const fromConfig = resolveStickyNotesLimits(config, undefined);
    expect(fromConfig.source).toBe('config');
    expect(fromConfig.defaultsSource).toBe('config');
    expect(fromConfig.value).toEqual({ maxCount: 10, maxChars: 500 });

    const fromRuntime = resolveStickyNotesLimits(config, { maxCount: 3 });
    expect(fromRuntime.source).toBe('runtime');
    expect(fromRuntime.defaultsSource).toBe('config');
    // runtime перекрыл только своё поле, config остальное сохранил.
    expect(fromRuntime.value).toEqual({ maxCount: 3, maxChars: 500 });
  });

  it('пустые объекты трактуются как «не задано»', () => {
    const resolved = resolveStickyNotesLimits({}, {});
    expect(resolved.source).toBe('default');
    expect(resolved.value).toEqual({ maxCount: 50, maxChars: 2000 });
  });

  it('живое состояние: setRuntime применяется сразу, сброс возвращает config/default', () => {
    const live = createLiveStickyNotesLimits({ config: { maxChars: 300 } });
    expect(live.getLimits()).toEqual({ maxCount: 50, maxChars: 300 });
    expect(live.resolve().source).toBe('config');

    live.setRuntime({ maxCount: 5 });
    expect(live.getLimits()).toEqual({ maxCount: 5, maxChars: 300 });
    expect(live.resolve().source).toBe('runtime');
    expect(live.getRuntime()).toEqual({ maxCount: 5 });

    live.setRuntime(undefined);
    expect(live.getLimits()).toEqual({ maxCount: 50, maxChars: 300 });
    expect(live.resolve().source).toBe('config');
  });

  it('runtime-хранилище: get/set/clear stickyNotesLimits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-sticky-notes-store-'));
    try {
      const store = new RuntimeSettingsStore({ dataDir: dir });
      expect(await store.getStickyNotesLimits()).toBeUndefined();
      await store.setStickyNotesLimits({ maxChars: 100 });
      expect(await store.getStickyNotesLimits()).toEqual({ maxChars: 100 });
      await store.clearStickyNotesLimits();
      expect(await store.getStickyNotesLimits()).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveInstructionsLimits (instructions)', () => {
  it('отсутствует → дефолты схемы 10000/3000/524288', () => {
    const resolved = resolveInstructionsLimits(undefined, undefined);
    expect(resolved.source).toBe('default');
    expect(resolved.defaultsSource).toBe('default');
    expect(resolved.value).toEqual({ maxChars: 10_000, lazyMaxChars: 3_000, totalMaxChars: 524_288 });
    expect(DEFAULT_INSTRUCTIONS_LIMITS).toEqual(resolved.value);
  });

  it('приоритет: runtime > config > default, runtime-патч мёржится поверх config', () => {
    const config = { maxChars: 80_000, lazyMaxChars: 30_000 };

    const fromConfig = resolveInstructionsLimits(config, undefined);
    expect(fromConfig.source).toBe('config');
    expect(fromConfig.defaultsSource).toBe('config');
    expect(fromConfig.value).toEqual({ maxChars: 80_000, lazyMaxChars: 30_000, totalMaxChars: 524_288 });

    const fromRuntime = resolveInstructionsLimits(config, { maxChars: 90_000 });
    expect(fromRuntime.source).toBe('runtime');
    expect(fromRuntime.defaultsSource).toBe('config');
    // runtime перекрыл только своё поле, config остальное сохранил.
    expect(fromRuntime.value).toEqual({ maxChars: 90_000, lazyMaxChars: 30_000, totalMaxChars: 524_288 });
  });

  it('пустые объекты трактуются как «не задано»', () => {
    const resolved = resolveInstructionsLimits({}, {});
    expect(resolved.source).toBe('default');
    expect(resolved.value).toEqual({ maxChars: 10_000, lazyMaxChars: 3_000, totalMaxChars: 524_288 });
  });

  it('живое состояние: setRuntime применяется сразу, сброс возвращает config/default', () => {
    const live = createLiveInstructionsLimits({ config: { lazyMaxChars: 30_000 } });
    expect(live.getLimits()).toEqual({ maxChars: 10_000, lazyMaxChars: 30_000, totalMaxChars: 524_288 });
    expect(live.resolve().source).toBe('config');

    live.setRuntime({ maxChars: 90_000 });
    expect(live.getLimits()).toEqual({ maxChars: 90_000, lazyMaxChars: 30_000, totalMaxChars: 524_288 });
    expect(live.resolve().source).toBe('runtime');
    expect(live.getRuntime()).toEqual({ maxChars: 90_000 });

    live.setRuntime(undefined);
    expect(live.getLimits()).toEqual({ maxChars: 10_000, lazyMaxChars: 30_000, totalMaxChars: 524_288 });
    expect(live.resolve().source).toBe('config');
  });

  it('runtime-хранилище: get/set/clear instructionsLimits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-instructions-store-'));
    try {
      const store = new RuntimeSettingsStore({ dataDir: dir });
      expect(await store.getInstructionsLimits()).toBeUndefined();
      await store.setInstructionsLimits({ lazyMaxChars: 25_000 });
      expect(await store.getInstructionsLimits()).toEqual({ lazyMaxChars: 25_000 });
      await store.clearInstructionsLimits();
      expect(await store.getInstructionsLimits()).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveEffectiveInstructionsLimits (проектный слой)', () => {
  it('приоритет: project > runtime > config > default', () => {
    const config = { maxChars: 80_000, lazyMaxChars: 30_000 };
    const runtime = { maxChars: 90_000 };

    expect(resolveEffectiveInstructionsLimits({}).source).toBe('default');
    expect(resolveEffectiveInstructionsLimits({ config }).source).toBe('config');
    expect(resolveEffectiveInstructionsLimits({ config, runtime }).source).toBe('runtime');

    const withProject = resolveEffectiveInstructionsLimits({
      config,
      runtime,
      project: { lazyMaxChars: 5_000 },
    });
    expect(withProject.source).toBe('project');
    // Проект перекрыл только своё поле; остальное — из runtime/config.
    expect(withProject.value).toEqual({
      maxChars: 90_000,
      lazyMaxChars: 5_000,
      totalMaxChars: 524_288,
    });
  });

  it('totalMaxChars проектом НЕ перекрывается (только инстансная настройка)', () => {
    const resolved = resolveEffectiveInstructionsLimits({
      runtime: { totalMaxChars: 200_000 },
      // Проектный слой такого поля не имеет — передача игнорируется.
      project: { maxChars: 20_000 } as never,
    });
    expect(resolved.value.totalMaxChars).toBe(200_000);
    expect(resolved.value.maxChars).toBe(20_000);
  });

  it('пустой проектный объект — слоя нет (источник ниже)', () => {
    const resolved = resolveEffectiveInstructionsLimits({ project: {}, config: { maxChars: 80_000 } });
    expect(resolved.source).toBe('config');
    expect(resolved.value.maxChars).toBe(80_000);
  });

  it('live.resolveWithProject: проектный слой поверх runtime/config', () => {
    const live = createLiveInstructionsLimits({ config: { maxChars: 80_000, lazyMaxChars: 30_000 } });
    live.setRuntime({ maxChars: 90_000 });

    expect(live.resolveWithProject(undefined).value).toEqual({
      maxChars: 90_000,
      lazyMaxChars: 30_000,
      totalMaxChars: 524_288,
    });
    expect(live.resolveWithProject(undefined).source).toBe('runtime');

    const withProject = live.resolveWithProject({ maxChars: 20_000, lazyMaxChars: 4_000 });
    expect(withProject.source).toBe('project');
    expect(withProject.value).toEqual({
      maxChars: 20_000,
      lazyMaxChars: 4_000,
      totalMaxChars: 524_288,
    });
  });
});

describe('resolveSshMode / createLiveSshMode (ssh.mode, PROP-124)', () => {
  it('приоритет env > runtime > config > default', () => {
    expect(resolveSshMode(undefined, undefined, {}).value).toBe('tools');
    expect(resolveSshMode('agent', undefined, {}).value).toBe('agent');
    expect(resolveSshMode('tools', 'agent', {}).value).toBe('agent');
    const fromEnv = resolveSshMode('tools', 'tools', { [SSH_MODE_ENV]: 'agent' });
    expect(fromEnv.value).toBe('agent');
    expect(fromEnv.source).toBe('env');
    expect(fromEnv.envLocked).toBe(true);
  });

  it('невалидное значение env → ошибка конфигурации (fail-closed)', () => {
    const env = { [SSH_MODE_ENV]: 'xxx' };
    // Ровно как у эталонной enum-переменной `SYNTH_EXECUTION_MODE`: невалидное
    // значение — исключение, а не тихий дефолт.
    const reference = (): unknown =>
      resolveExecutionMode(
        { execution: { mode: 'inline' } } as unknown as SynthConfig,
        { SYNTH_EXECUTION_MODE: 'inlne' },
      );
    expect(reference).toThrow(/SYNTH_EXECUTION_MODE/);
    expect(() => resolveSshMode(undefined, undefined, env)).toThrow(/SYNTH_SSH_MODE/);
    // Живое состояние падает при создании — инстанс с такой переменной не
    // поднимается (проверка на старте, а не на первом запросе).
    expect(() => createLiveSshMode({ env })).toThrow(/SYNTH_SSH_MODE/);
  });

  it('пустое значение env — «не задано» (дефолт)', () => {
    expect(resolveSshMode(undefined, undefined, { [SSH_MODE_ENV]: '' }).value).toBe('tools');
  });
});

describe('resolveSessionOpsPerMinute (limits.sessionOpsPerMinute)', () => {
  it('config, равный дефолту → source:"default" (схема префилит дефолт)', () => {
    // На чистом инстансе `config.synth.limits.sessionOpsPerMinute` уже 10
    // (Zod `prefault`) — это «значение по умолчанию», а не явная настройка.
    expect(resolveSessionOpsPerMinute(DEFAULT_SESSION_OPS_PER_MINUTE, undefined, {})).toEqual({
      value: DEFAULT_SESSION_OPS_PER_MINUTE,
      source: 'default',
      envLocked: false,
    });
  });

  it('config не задан → source:"default"', () => {
    expect(resolveSessionOpsPerMinute(undefined, undefined, {})).toEqual({
      value: DEFAULT_SESSION_OPS_PER_MINUTE,
      source: 'default',
      envLocked: false,
    });
  });

  it('config, отличный от дефолта → source:"config"', () => {
    expect(resolveSessionOpsPerMinute(25, undefined, {})).toEqual({
      value: 25,
      source: 'config',
      envLocked: false,
    });
    // 0 (без лимита) — явное значение, не дефолт.
    expect(resolveSessionOpsPerMinute(0, undefined, {})).toEqual({
      value: 0,
      source: 'config',
      envLocked: false,
    });
  });

  it('runtime приоритетнее config; env приоритетнее runtime', () => {
    expect(resolveSessionOpsPerMinute(25, 40, {})).toEqual({
      value: 40,
      source: 'runtime',
      envLocked: false,
    });
    expect(resolveSessionOpsPerMinute(25, 40, { [SESSION_OPS_PER_MINUTE_ENV]: '7' })).toEqual({
      value: 7,
      source: 'env',
      envLocked: true,
    });
  });

  it('живое состояние: runtime-смена применяется без пересоздания', () => {
    const live = createLiveSessionOpsPerMinute({ config: DEFAULT_SESSION_OPS_PER_MINUTE, env: {} });
    expect(live.resolve().source).toBe('default');
    live.setRuntime(30);
    expect(live.resolve()).toEqual({ value: 30, source: 'runtime', envLocked: false });
    live.setRuntime(undefined);
    expect(live.resolve().source).toBe('default');
  });
});

describe('resolveSessionMaxAge (auth.sessionMaxAgeMinutes)', () => {
  it('config, равный дефолту → source:"default" (схема префилит дефолт)', () => {
    expect(resolveSessionMaxAge(DEFAULT_SESSION_MAX_AGE_MINUTES, undefined, {})).toEqual({
      value: DEFAULT_SESSION_MAX_AGE_MINUTES,
      source: 'default',
      envLocked: false,
    });
  });

  it('config не задан → source:"default" (1440 мин)', () => {
    expect(resolveSessionMaxAge(undefined, undefined, {})).toEqual({
      value: DEFAULT_SESSION_MAX_AGE_MINUTES,
      source: 'default',
      envLocked: false,
    });
  });

  it('config, отличный от дефолта → source:"config"', () => {
    expect(resolveSessionMaxAge(60, undefined, {})).toEqual({
      value: 60,
      source: 'config',
      envLocked: false,
    });
  });

  it('runtime приоритетнее config; env приоритетнее runtime', () => {
    expect(resolveSessionMaxAge(60, 120, {})).toEqual({
      value: 120,
      source: 'runtime',
      envLocked: false,
    });
    expect(resolveSessionMaxAge(60, 120, { [SESSION_MAX_AGE_MINUTES_ENV]: '30' })).toEqual({
      value: 30,
      source: 'env',
      envLocked: true,
    });
  });

  it('env вне границ/мусор — warn + игнор (fail-soft)', () => {
    for (const raw of ['0', '-5', '1.5', '525601', 'много']) {
      expect(resolveSessionMaxAge(60, 120, { [SESSION_MAX_AGE_MINUTES_ENV]: raw })).toEqual({
        value: 120,
        source: 'runtime',
        envLocked: false,
      });
    }
    // Пустая строка — «не задано», без перехода на следующий слой.
    expect(resolveSessionMaxAge(60, 120, { [SESSION_MAX_AGE_MINUTES_ENV]: '' })).toEqual({
      value: 120,
      source: 'runtime',
      envLocked: false,
    });
  });

  it('живое состояние: runtime-смена применяется без пересоздания, секунды = минуты × 60', () => {
    const live = createLiveSessionMaxAge({ config: DEFAULT_SESSION_MAX_AGE_MINUTES, env: {} });
    expect(live.resolve().source).toBe('default');
    expect(live.getMinutes()).toBe(DEFAULT_SESSION_MAX_AGE_MINUTES);
    expect(live.getSeconds()).toBe(DEFAULT_SESSION_MAX_AGE_MINUTES * 60);

    live.setRuntime(90);
    expect(live.resolve()).toEqual({ value: 90, source: 'runtime', envLocked: false });
    expect(live.getSeconds()).toBe(5400);

    live.setRuntime(undefined);
    expect(live.resolve().source).toBe('default');
  });
});

describe('RuntimeSettingsStore: project-trust скиллов (ADR-126/ADR-069)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-runtime-settings-trust-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('set/get/clear (undefined — runtime не задан)', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await store.getSkillsTrustedProjectDirs()).toBeUndefined();

    await store.setSkillsTrustedProjectDirs([' /work/a ', '/work/b']);
    expect(await store.getSkillsTrustedProjectDirs()).toEqual([' /work/a ', '/work/b']);

    await store.clearSkillsTrustedProjectDirs();
    expect(await store.getSkillsTrustedProjectDirs()).toBeUndefined();
  });

  it('clear не трогает соседние секции', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setSkillsPolicy('available');
    await store.setSkillsTrustedProjectDirs(['/work']);
    await store.clearSkillsTrustedProjectDirs();

    expect(await store.getSkillsPolicy()).toBe('available');
    expect((await store.load()).skillsTrustedProjectDirs).toBeUndefined();
  });
});

describe('RuntimeSettingsStore: каталог профилей исполнения (ADR-135)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-runtime-settings-execution-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('set/get/clear (undefined — runtime-каталог не задан)', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    expect(await store.getExecution()).toBeUndefined();

    await store.setExecution({
      defaultProfile: 'p1',
      pooling: 'project',
      profiles: { p1: { image: 'img:1' } },
    });
    expect(await store.getExecution()).toEqual({
      defaultProfile: 'p1',
      pooling: 'project',
      profiles: { p1: { image: 'img:1' } },
    });

    await store.clearExecution();
    expect(await store.getExecution()).toBeUndefined();
  });

  it('clear не трогает соседние секции', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setSshMode('agent');
    await store.setExecution({ profiles: { p1: { url: ['http://p1:8080'] } } });
    await store.clearExecution();

    expect(await store.getSshMode()).toBe('agent');
    expect((await store.load()).execution).toBeUndefined();
  });

  it('readExecutionRuntimeSettings: невалидная секция игнорируется (fail-soft)', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setExecution({ unknownField: 1 } as never);
    expect(await readExecutionRuntimeSettings(store)).toBeUndefined();
  });
});

describe('RuntimeSettingsStore: терминалы (PROP-132)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-runtime-settings-terminal-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('setTerminal сохраняет мастер-флаги и параметры выполнения', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setTerminal({
      enabled: false,
      autoRestore: false,
      idleMinutes: 720,
      maxPerProject: 4,
      maxPerInstance: 16,
      shell: '/bin/zsh',
      auditInput: false,
    });

    expect(await store.getTerminal()).toEqual({
      enabled: false,
      autoRestore: false,
      idleMinutes: 720,
      maxPerProject: 4,
      maxPerInstance: 16,
      shell: '/bin/zsh',
      auditInput: false,
    });
  });

  it('shell: null (платформенный дефолт) — валидное runtime-значение, не «не задано»', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setTerminal({ shell: null });

    const runtime = await store.getTerminal();
    expect('shell' in runtime).toBe(true);
    expect(runtime.shell).toBeNull();
  });

  it('clearTerminal сбрасывает всю секцию, соседние не трогает', async () => {
    const store = new RuntimeSettingsStore({ dataDir: tmpDir });
    await store.setSshMode('agent');
    await store.setTerminal({ idleMinutes: 60 });
    await store.clearTerminal();

    expect(await store.getTerminal()).toEqual({});
    expect(await store.getSshMode()).toBe('agent');
  });
});

describe('resolveBackgroundConfig / createLiveBackgroundSettings (background)', () => {
  it('приоритет env > runtime > config > default и sources по полям', () => {
    const fromDefault = resolveBackgroundConfig({ env: {} });
    expect(fromDefault.source).toBe('default');
    expect(fromDefault.effective).toEqual(DEFAULT_BACKGROUND_CONFIG);

    const config = { maxRunsPerSession: 4 };
    const fromConfig = resolveBackgroundConfig({ config, env: {} });
    expect(fromConfig.source).toBe('config');
    expect(fromConfig.effective.maxRunsPerSession).toBe(4);
    expect(fromConfig.sources.maxRunsPerSession).toBe('config');
    expect(fromConfig.sources.enabled).toBe('default');

    const fromRuntime = resolveBackgroundConfig({ config, runtime: { maxRunsPerSession: 2 }, env: {} });
    expect(fromRuntime.source).toBe('runtime');
    expect(fromRuntime.effective.maxRunsPerSession).toBe(2);
    // Незаданное поле — из config/дефолта, не из runtime.
    expect(fromRuntime.effective.maxSubagentsPerSession).toBe(
      DEFAULT_BACKGROUND_CONFIG.maxSubagentsPerSession,
    );

    const fromEnv = resolveBackgroundConfig({
      config,
      runtime: { maxRunsPerSession: 2 },
      env: { SYNTH_BACKGROUND_MAX_RUNS_PER_SESSION: '7' },
    });
    expect(fromEnv.source).toBe('env');
    expect(fromEnv.effective.maxRunsPerSession).toBe(7);
    expect(fromEnv.envLocked).toBe(true);
  });

  it('envLockedFields — по полю: фиксация enabled не блокирует retentionDays', () => {
    const resolved = resolveBackgroundConfig({
      env: { SYNTH_BACKGROUND_ENABLED: 'false' },
      runtime: { retentionDays: 30 },
    });
    expect(resolved.effective.enabled).toBe(false);
    expect(resolved.effective.retentionDays).toBe(30);
    expect(resolved.sources.retentionDays).toBe('runtime');
    expect(resolved.envLocked).toBe(true);
    expect(resolved.envLockedFields).toEqual(['enabled']);
  });

  it('retentionDays <= 0 — «без ограничения» (допустимо)', () => {
    expect(resolveBackgroundConfig({ env: {} }).effective.retentionDays).toBe(
      DEFAULT_BACKGROUND_CONFIG.retentionDays,
    );
    expect(
      resolveBackgroundConfig({ runtime: { retentionDays: 0 }, env: {} }).effective.retentionDays,
    ).toBe(0);
    expect(
      resolveBackgroundConfig({ runtime: { retentionDays: -1 }, env: {} }).effective.retentionDays,
    ).toBe(-1);
    expect(
      resolveBackgroundConfig({
        env: { SYNTH_BACKGROUND_RETENTION_DAYS: '-3' },
      }).effective.retentionDays,
    ).toBe(-3);
  });

  it('живой резолвер: refresh() подхватывает saved-патч, getLimits/геттеры — сразу', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-background-live-'));
    try {
      const store = new RuntimeSettingsStore({ dataDir: dir });
      const live = createLiveBackgroundSettings({ store, env: {} });
      await live.refresh();
      expect(live.getLimits()).toEqual({
        maxSubagentsPerSession: DEFAULT_BACKGROUND_CONFIG.maxSubagentsPerSession,
        maxProcessesPerSession: DEFAULT_BACKGROUND_CONFIG.maxProcessesPerSession,
        maxRunsPerSession: DEFAULT_BACKGROUND_CONFIG.maxRunsPerSession,
      });

      await store.setBackground({ maxRunsPerSession: 1, logMaxBytes: 0 });
      await live.refresh();
      expect(live.getLimits().maxRunsPerSession).toBe(1);
      expect(live.getMaxLogBytes()).toBe(0);
      expect(live.resolve().source).toBe('runtime');

      live.setRuntime(undefined);
      expect(live.getMaxLogBytes()).toBe(DEFAULT_BACKGROUND_CONFIG.logMaxBytes);
      expect(live.isEnabled()).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * PROP-145 (фаза 4b): секция `security.obfuscation` — стартовая настройка
 * (не runtime), поэтому `mergeSecurityConfig` обязан переносить её из `config`.
 *
 * Дефект, который закрывает тест: без явного поля секция исчезала бы, как только
 * в `settings.json` появляются runtime-настройки безопасности (`protectedPaths`
 * и т.п.), — авто-захват молча выключился бы (его дефолт `off`).
 */
describe('mergeSecurityConfig: секция obfuscation не теряется (PROP-145 фаза 4b)', () => {
  const base: SecurityConfig = {
    obfuscation: { autoCapture: 'project', autoCaptureTtlDays: 7, autoCaptureLimitPerScope: 3 },
  } as SecurityConfig;

  it('runtime-настройки есть — obfuscation переносится из config как есть', () => {
    const merged = mergeSecurityConfig(base, { protectedPaths: { enabled: false }, askTimeoutMs: 5_000 });

    expect(merged?.obfuscation).toEqual({
      autoCapture: 'project',
      autoCaptureTtlDays: 7,
      autoCaptureLimitPerScope: 3,
    });
    expect(merged?.protectedPaths?.enabled).toBe(false);
    expect(merged?.askTimeoutMs).toBe(5_000);
  });

  it('runtime-настроек нет — секция тоже сохраняется', () => {
    expect(mergeSecurityConfig(base, {})?.obfuscation).toEqual(base.obfuscation);
  });

  it('config без секции (старый файл) — поле остаётся пустым, дефолты даёт резолвер', () => {
    const merged = mergeSecurityConfig({} as SecurityConfig, { protectedPaths: { enabled: true } });

    expect(merged?.obfuscation).toBeUndefined();
  });

  it('ни config, ни runtime — результата нет (поведение не меняется)', () => {
    expect(mergeSecurityConfig(undefined, {})).toBeUndefined();
  });
});
