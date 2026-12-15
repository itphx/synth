import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ENV_OVERRIDES,
  applyEnvOverrides,
  applyObjectEnvOverrides,
  BOOTSTRAP_SERVICE_KEYS_ENV,
  OAUTH_PROVIDERS_ENV,
  ATTACHMENTS_MODALITIES_ENV,
  envOverrideName,
  parseApiKeyRoles,
  parseAttachmentsModalities,
  parseEnvValue,
  toSnakeCase,
} from './env-overrides.js';
import { defaultConfig } from './defaults.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('toSnakeCase / envOverrideName (ADR-023)', () => {
  it('camelCase → SNAKE_CASE', () => {
    expect(toSnakeCase('autoBind')).toBe('AUTO_BIND');
    expect(toSnakeCase('ephemeralTtl')).toBe('EPHEMERAL_TTL');
    expect(toSnakeCase('timeoutMs')).toBe('TIMEOUT_MS');
    expect(toSnakeCase('keyRateLimitPerMinute')).toBe('KEY_RATE_LIMIT_PER_MINUTE');
    expect(toSnakeCase('enabled')).toBe('ENABLED');
  });

  it('имя env = SYNTH_<SECTION>_<KEY>', () => {
    expect(envOverrideName({ section: 'events', key: 'autoBind', type: 'boolean' })).toBe(
      'SYNTH_EVENTS_AUTO_BIND',
    );
    expect(envOverrideName({ section: 'decision', key: 'provider', type: 'string' })).toBe(
      'SYNTH_DECISION_PROVIDER',
    );
    expect(envOverrideName({ section: 'scheduler', key: 'tickSec', type: 'number' })).toBe(
      'SYNTH_SCHEDULER_TICK_SEC',
    );
    // ADR-094: имя совпадает с Helm-чартом (`SYNTH_METRICS_ENABLED`).
    expect(envOverrideName({ section: 'metrics', key: 'enabled', type: 'boolean' })).toBe(
      'SYNTH_METRICS_ENABLED',
    );
    // PROP-132: мастер-выключатель терминалов.
    expect(envOverrideName({ section: 'terminal', key: 'enabled', type: 'boolean' })).toBe(
      'SYNTH_TERMINAL_ENABLED',
    );
    // ADR-115: лимиты вложений.
    expect(envOverrideName({ section: 'attachments', key: 'maxBytesPerFile', type: 'number' })).toBe(
      'SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE',
    );
    // agents: предохранитель бюджета промпта саб-агента.
    expect(envOverrideName({ section: 'agents', key: 'subagentMaxInputTokens', type: 'number' })).toBe(
      'SYNTH_AGENTS_SUBAGENT_MAX_INPUT_TOKENS',
    );
    // agents: лимит глубины вложенности саб-агентов.
    expect(envOverrideName({ section: 'agents', key: 'subagentDepth', type: 'number' })).toBe(
      'SYNTH_AGENTS_SUBAGENT_DEPTH',
    );
    // limits: лимит тяжёлых операций с сессиями в минуту.
    expect(envOverrideName({ section: 'limits', key: 'sessionOpsPerMinute', type: 'number' })).toBe(
      'SYNTH_LIMITS_SESSION_OPS_PER_MINUTE',
    );
    // llm: лимит вывода по умолчанию.
    expect(envOverrideName({ section: 'llm', key: 'maxTokens', type: 'number' })).toBe(
      'SYNTH_LLM_MAX_TOKENS',
    );
    // tools: общий предел вывода инструментов.
    expect(envOverrideName({ section: 'tools', key: 'outputMaxLines', type: 'number' })).toBe(
      'SYNTH_TOOLS_OUTPUT_MAX_LINES',
    );
    expect(envOverrideName({ section: 'tools', key: 'outputMaxBytes', type: 'number' })).toBe(
      'SYNTH_TOOLS_OUTPUT_MAX_BYTES',
    );
    // context: политика ограничения контекстного окна.
    expect(envOverrideName({ section: 'context', key: 'windowPolicy', type: 'string' })).toBe(
      'SYNTH_CONTEXT_WINDOW_POLICY',
    );
  });

  it('реестр содержит уникальные env-имена', () => {
    const names = ENV_OVERRIDES.map(envOverrideName);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('parseEnvValue (ADR-023)', () => {
  it('boolean: true/1/false/0 регистронезависимо', () => {
    expect(parseEnvValue('true', 'boolean')).toEqual({ ok: true, value: true });
    expect(parseEnvValue('TRUE', 'boolean')).toEqual({ ok: true, value: true });
    expect(parseEnvValue('1', 'boolean')).toEqual({ ok: true, value: true });
    expect(parseEnvValue('false', 'boolean')).toEqual({ ok: true, value: false });
    expect(parseEnvValue('False', 'boolean')).toEqual({ ok: true, value: false });
    expect(parseEnvValue('0', 'boolean')).toEqual({ ok: true, value: false });
  });

  it('boolean: мусор → невалидно', () => {
    expect(parseEnvValue('maybe', 'boolean')).toEqual({ ok: false });
    expect(parseEnvValue('yes', 'boolean')).toEqual({ ok: false });
    expect(parseEnvValue('2', 'boolean')).toEqual({ ok: false });
  });

  it('number: Number() с проверкой isFinite', () => {
    expect(parseEnvValue('42', 'number')).toEqual({ ok: true, value: 42 });
    expect(parseEnvValue('0', 'number')).toEqual({ ok: true, value: 0 });
    expect(parseEnvValue('-5', 'number')).toEqual({ ok: true, value: -5 });
    expect(parseEnvValue('1.5', 'number')).toEqual({ ok: true, value: 1.5 });
    expect(parseEnvValue('1e3', 'number')).toEqual({ ok: true, value: 1000 });
  });

  it('number: NaN/Infinity/мусор → невалидно', () => {
    expect(parseEnvValue('abc', 'number')).toEqual({ ok: false });
    expect(parseEnvValue('12abc', 'number')).toEqual({ ok: false });
    expect(parseEnvValue('Infinity', 'number')).toEqual({ ok: false });
  });

  it('string: как есть', () => {
    expect(parseEnvValue('ephemeral', 'string')).toEqual({ ok: true, value: 'ephemeral' });
    expect(parseEnvValue(' lead ', 'string')).toEqual({ ok: true, value: ' lead ' });
  });

  it('пустая строка → «не задано» (все типы)', () => {
    expect(parseEnvValue('', 'boolean')).toEqual({ ok: false });
    expect(parseEnvValue('', 'number')).toEqual({ ok: false });
    expect(parseEnvValue('', 'string')).toEqual({ ok: false });
  });
});

describe('applyEnvOverrides (ADR-023)', () => {
  function makeConfig(): Record<string, unknown> {
    return {
      llm: { defaultProvider: '', defaultModel: '', maxRetries: 3, timeout: 60, maxTokens: 32768, cache: 'auto' },
      events: { enabled: true, autoBind: false, ephemeralTtl: '24h', journalRetentionDays: 30 },
      scheduler: { tickSec: 60, catchUp: 'skip' },
      webhooks: { enabled: false },
      decision: { enabled: false, provider: '', model: '', confidenceThreshold: 0.6 },
      analytics: { retentionDays: 400 },
      questions: { timeoutMs: 600_000, retentionDays: 14 },
      background: { enabled: true, maxSubagentsPerSession: 2, maxProcessesPerSession: 5, maxRunsPerSession: 10, logMaxBytes: 10_485_760 },
      recovery: { autoResume: true, maxAttempts: 3, crashLoop: { windowMinutes: 10, maxRestarts: 3 } },
      agents: { subagentMaxInputTokens: 0, subagentDepth: 1 },
      limits: { sessionOpsPerMinute: 10 },
      attachments: {
        enabled: true,
        modalities: { image: true, pdf: true, audio: true, video: true },
        maxBytesPerFile: 26_214_400,
        maxFilesPerMessage: 10,
        maxBytesPerSession: 1_073_741_824,
        allowedMimePrefixes: ['image/', 'audio/', 'video/', 'application/pdf', 'text/'],
        workspaceFallback: true,
        gcDays: 30,
      },
      metrics: { enabled: false },
      tools: { outputMaxLines: 2000, outputMaxBytes: 51_200 },
    };
  }

  it('применяет скалярные оверрайды нужных типов', () => {
    const cfg = applyEnvOverrides(makeConfig(), {
      SYNTH_LLM_MAX_TOKENS: '16384',
      SYNTH_EVENTS_AUTO_BIND: 'true',
      SYNTH_EVENTS_ENABLED: '0',
      SYNTH_EVENTS_EPHEMERAL_TTL: '15m',
      SYNTH_EVENTS_JOURNAL_RETENTION_DAYS: '7',
      SYNTH_SCHEDULER_TICK_SEC: '120',
      SYNTH_SCHEDULER_CATCH_UP: 'once',
      SYNTH_WEBHOOKS_ENABLED: '1',
      SYNTH_DECISION_PROVIDER: 'systemone',
      SYNTH_DECISION_MODEL: 'clef-flash',
      SYNTH_DECISION_CONFIDENCE_THRESHOLD: '0.9',
      SYNTH_ANALYTICS_RETENTION_DAYS: '30',
      SYNTH_QUESTIONS_TIMEOUT_MS: '0',
      SYNTH_QUESTIONS_RETENTION_DAYS: '7',
      SYNTH_BACKGROUND_MAX_PROCESSES_PER_SESSION: '3',
      SYNTH_BACKGROUND_LOG_MAX_BYTES: '2048',
      SYNTH_AGENTS_SUBAGENT_MAX_INPUT_TOKENS: '90000',
      SYNTH_AGENTS_SUBAGENT_DEPTH: '2',
      SYNTH_LIMITS_SESSION_OPS_PER_MINUTE: '25',
      SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE: '10485760',
      SYNTH_ATTACHMENTS_MAX_FILES_PER_MESSAGE: '4',
      SYNTH_ATTACHMENTS_MAX_BYTES_PER_SESSION: '104857600',
      SYNTH_ATTACHMENTS_GC_DAYS: '7',
      SYNTH_ATTACHMENTS_ENABLED: '0',
      SYNTH_ATTACHMENTS_WORKSPACE_FALLBACK: 'false',
      SYNTH_METRICS_ENABLED: 'true',
      SYNTH_TOOLS_OUTPUT_MAX_LINES: '500',
      SYNTH_TOOLS_OUTPUT_MAX_BYTES: '4096',
      SYNTH_CONTEXT_WINDOW_POLICY: 'enforce',
    });

    expect(cfg.events).toEqual({
      enabled: false,
      autoBind: true,
      ephemeralTtl: '15m',
      journalRetentionDays: 7,
    });
    // llm.maxTokens: лимит вывода по умолчанию.
    expect((cfg.llm as Record<string, unknown>).maxTokens).toBe(16_384);
    // context.windowPolicy: политика ограничения контекстного окна.
    expect((cfg.context as Record<string, unknown>).windowPolicy).toBe('enforce');
    expect(cfg.scheduler).toEqual({ tickSec: 120, catchUp: 'once' });
    expect(cfg.webhooks).toEqual({ enabled: true });
    expect(cfg.decision).toEqual({
      enabled: false,
      provider: 'systemone',
      model: 'clef-flash',
      confidenceThreshold: 0.9,
    });
    // ADR-102: retention суточных роллапов аналитики.
    expect(cfg.analytics).toEqual({ retentionDays: 30 });
    // Этап 1 roadmap 0.13 (блок 3): секция `questions` (таймаут ответа + retention).
    expect(cfg.questions).toEqual({ timeoutMs: 0, retentionDays: 7 });
    // PROP-097: лимит фоновых процессов и предел размера лога.
    expect(cfg.background).toMatchObject({ maxProcessesPerSession: 3, logMaxBytes: 2048 });
    // agents: предохранитель бюджета промпта саб-агента + лимит глубины вложенности.
    expect(cfg.agents).toEqual({ subagentMaxInputTokens: 90_000, subagentDepth: 2 });
    // limits: лимит тяжёлых операций с сессиями в минуту.
    expect(cfg.limits).toEqual({ sessionOpsPerMinute: 25 });
    // ADR-115: лимиты и мастер-выключатель вложений сообщений.
    expect(cfg.attachments).toEqual({
      enabled: false,
      modalities: { image: true, pdf: true, audio: true, video: true },
      maxBytesPerFile: 10_485_760,
      maxFilesPerMessage: 4,
      maxBytesPerSession: 104_857_600,
      allowedMimePrefixes: ['image/', 'audio/', 'video/', 'application/pdf', 'text/'],
      workspaceFallback: false,
      gcDays: 7,
    });
    // ADR-094: Helm ставит SYNTH_METRICS_ENABLED — имя env должно совпадать.
    expect(cfg.metrics).toEqual({ enabled: true });
    // Общий предел вывода инструментов.
    expect(cfg.tools).toEqual({ outputMaxLines: 500, outputMaxBytes: 4096 });
  });

  it('ADR-149: SYNTH_RECOVERY_* применяются к секции recovery', () => {
    const cfg = applyEnvOverrides(makeConfig(), {
      SYNTH_RECOVERY_AUTO_RESUME: 'false',
      SYNTH_RECOVERY_MAX_ATTEMPTS: '5',
      SYNTH_RECOVERY_CRASH_LOOP_WINDOW_MINUTES: '30',
      SYNTH_RECOVERY_CRASH_LOOP_MAX_RESTARTS: '7',
    });

    expect(cfg.recovery).toEqual({
      autoResume: false,
      maxAttempts: 5,
      crashLoop: { windowMinutes: 30, maxRestarts: 7 },
    });
  });

  it('ADR-149: невалидное значение SYNTH_RECOVERY_MAX_ATTEMPTS → warn + игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_RECOVERY_MAX_ATTEMPTS: 'много' });

    expect(cfg.recovery).toMatchObject({ maxAttempts: 3 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('SYNTH_RECOVERY_MAX_ATTEMPTS');
  });

  it('PROP-132: SYNTH_TERMINAL_ENABLED применяется к секции terminal', () => {
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_TERMINAL_ENABLED: 'false' });
    expect(cfg.terminal).toEqual({ enabled: false });

    const cfgOn = applyEnvOverrides(makeConfig(), { SYNTH_TERMINAL_ENABLED: 'true' });
    expect(cfgOn.terminal).toEqual({ enabled: true });
  });

  it('PROP-132: невалидное значение SYNTH_TERMINAL_ENABLED → warn + игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_TERMINAL_ENABLED: 'maybe' });

    expect(cfg.terminal).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('SYNTH_TERMINAL_ENABLED');
  });

  it('PROP-132: пустое значение SYNTH_TERMINAL_ENABLED → тихий игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_TERMINAL_ENABLED: '' });

    expect(cfg.terminal).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('PROP-132: SYNTH_TERMINAL_AUTO_RESTORE применяется к секции terminal', () => {
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_TERMINAL_AUTO_RESTORE: 'false' });
    expect(cfg.terminal).toEqual({ autoRestore: false });

    const cfgOn = applyEnvOverrides(makeConfig(), { SYNTH_TERMINAL_AUTO_RESTORE: 'true' });
    expect(cfgOn.terminal).toEqual({ autoRestore: true });
  });

  it('PROP-132: env-оверрайды terminal независимы (enabled + autoRestore)', () => {
    const cfg = applyEnvOverrides(makeConfig(), {
      SYNTH_TERMINAL_ENABLED: 'false',
      SYNTH_TERMINAL_AUTO_RESTORE: 'true',
    });
    expect(cfg.terminal).toEqual({ enabled: false, autoRestore: true });
  });

  it('невалидное значение → warn + игнор, значение не меняется', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_EVENTS_AUTO_BIND: 'maybe' });

    expect(cfg.events).toMatchObject({ autoBind: false });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('SYNTH_EVENTS_AUTO_BIND');
  });

  it('пустая строка → тихий игнор (без warn)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_EVENTS_AUTO_BIND: '' });

    expect(cfg.events).toMatchObject({ autoBind: false });
    expect(warn).not.toHaveBeenCalled();
  });

  it('неизвестные env игнорируются молча', () => {    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(makeConfig(), {
      SYNTH_EVENTS_ALLOWED_SOURCES: 'telegram',
      SYNTH_UNKNOWN_KEY: 'x',
      SYNTH_DATA_DIR: '/tmp/data',
    });

    expect(cfg.events).toMatchObject({ autoBind: false, ephemeralTtl: '24h' });
    expect(cfg).not.toHaveProperty('SYNTH_UNKNOWN_KEY');
    expect(warn).not.toHaveBeenCalled();
  });

  it('не мутирует исходные секции (клонирование)', () => {
    const cfg = makeConfig();
    const originalEvents = cfg.events as Record<string, unknown>;
    applyEnvOverrides(cfg, { SYNTH_EVENTS_AUTO_BIND: 'true' });

    expect((cfg.events as Record<string, unknown>).autoBind).toBe(true);
    // Исходная ссылка на секцию не тронута — клон записан вместо мутации.
    expect(originalEvents.autoBind).toBe(false);
    expect(cfg.events).not.toBe(originalEvents);
  });

  // session.autoTitle: авто-именование сессии (вложенные ключи секции).
  it('применяет env-оверрайды session.autoTitle.*', () => {
    const cfg = applyEnvOverrides(makeConfig(), {
      SYNTH_SESSION_AUTO_TITLE_ENABLED: 'false',
      SYNTH_SESSION_AUTO_TITLE_DEFER_ON_CHATTER: 'false',
      SYNTH_SESSION_AUTO_TITLE_MAX_ATTEMPTS: '3',
      SYNTH_SESSION_AUTO_TITLE_MIN_SIGNAL_CHARS: '40',
    });

    expect(cfg.session).toEqual({
      autoTitle: {
        enabled: false,
        deferOnChatter: false,
        maxAttempts: 3,
        minSignalChars: 40,
      },
    });
  });

  it('session.autoTitle.*: невалидное значение → warn + игнор (значение не меняется)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(
      {
        ...makeConfig(),
        session: {
          autoTitle: { enabled: true, deferOnChatter: true, maxAttempts: 2, minSignalChars: 30 },
        },
      },
      {
        SYNTH_SESSION_AUTO_TITLE_ENABLED: 'perhaps',
        SYNTH_SESSION_AUTO_TITLE_MAX_ATTEMPTS: 'много',
      },
    );

    expect(cfg.session).toEqual({
      autoTitle: { enabled: true, deferOnChatter: true, maxAttempts: 2, minSignalChars: 30 },
    });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toContain('SYNTH_SESSION_AUTO_TITLE_ENABLED');
    expect(warn.mock.calls[1]?.[0]).toContain('SYNTH_SESSION_AUTO_TITLE_MAX_ATTEMPTS');
  });

  // ADR-090: env-переопределения секции `plugins` (создаётся, если секции нет).
  it('применяет env-оверрайды plugins.* (включая promptBlockMaxChars)', () => {
    const cfg = applyEnvOverrides(makeConfig(), {
      SYNTH_PLUGINS_ENABLED: 'false',
      SYNTH_PLUGINS_RUNTIME_INSTALL: 'allow',
      SYNTH_PLUGINS_TRUST_FLOOR: 'verified',
      SYNTH_PLUGINS_SCAN: 'disabled',
      SYNTH_PLUGINS_EXACT_HOST_EXCEPTIONS: '/etc/synth/plugin-hosts.txt',
      SYNTH_PLUGINS_PROMPT_BLOCK_MAX_CHARS: '8000',
      SYNTH_PLUGINS_EXECUTION_ENABLED: 'true',
    });

    expect(cfg.plugins).toEqual({
      enabled: false,
      runtimeInstall: 'allow',
      trustFloor: 'verified',
      scan: 'disabled',
      exactHostExceptions: '/etc/synth/plugin-hosts.txt',
      promptBlockMaxChars: 8000,
      executionEnabled: true,
    });
  });

  it('plugins.executionEnabled: невалидное значение → warn + игнор (ADR-090 Ф1)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_PLUGINS_EXECUTION_ENABLED: 'perhaps' });

    expect(cfg.plugins).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('SYNTH_PLUGINS_EXECUTION_ENABLED');
  });

  it('plugins.*: невалидное число → warn + игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_PLUGINS_PROMPT_BLOCK_MAX_CHARS: 'many' });

    expect(cfg.plugins).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('SYNTH_PLUGINS_PROMPT_BLOCK_MAX_CHARS');
  });

  // ADR-090 (WP-F): провайдер/модель эмбеддингов для `facade.embed`.
  it('применяет env-оверрайды провайдера/модели эмбеддингов (SYNTH_PLUGINS_EMBEDDING_*)', () => {
    const cfg = applyEnvOverrides(makeConfig(), {
      SYNTH_PLUGINS_EMBEDDING_PROVIDER: 'ollama',
      SYNTH_PLUGINS_EMBEDDING_MODEL: 'nomic-embed-text',
    });

    expect(cfg.plugins).toEqual({
      embeddingProvider: 'ollama',
      embeddingModel: 'nomic-embed-text',
    });
  });

  it('plugins.registry: URL нормализуется (trim, слэш, регистр хоста)', () => {
    const cfg = applyEnvOverrides(makeConfig(), {
      SYNTH_PLUGINS_REGISTRY: ' HTTPS://Git.Example.COM/api/packages/itphx/npm/ ',
    });
    expect(cfg.plugins).toEqual({
      registry: 'https://git.example.com/api/packages/itphx/npm',
    });
  });

  it('plugins.registry: невалидный URL → warn + игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_PLUGINS_REGISTRY: 'not a url' });
    expect(cfg.plugins).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('SYNTH_PLUGINS_REGISTRY');
  });

  it('plugins.trustedRegistries: csv и JSON-массив нормализуются (applyObjectEnvOverrides)', () => {
    const csv = applyObjectEnvOverrides(makeConfig(), {
      SYNTH_PLUGINS_TRUSTED_REGISTRIES:
        'https://Git.Example.COM/npm/, https://registry.npmjs.org',
    });
    expect(csv.plugins).toEqual({
      trustedRegistries: [
        'https://git.example.com/npm',
        'https://registry.npmjs.org',
      ],
    });

    const json = applyObjectEnvOverrides(makeConfig(), {
      SYNTH_PLUGINS_TRUSTED_REGISTRIES: JSON.stringify([
        'https://GIT.example.com/api/packages/itphx/npm/',
      ]),
    });
    expect(json.plugins).toEqual({
      trustedRegistries: ['https://git.example.com/api/packages/itphx/npm'],
    });
  });

  it('plugins.trustedRegistries: невалидные элементы пропускаются с warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyObjectEnvOverrides(makeConfig(), {
      SYNTH_PLUGINS_TRUSTED_REGISTRIES: 'not-a-url, https://git.example.com/npm',
    });
    expect(cfg.plugins).toEqual({ trustedRegistries: ['https://git.example.com/npm'] });
    expect(warn).toHaveBeenCalled();
  });

  it('plugins.trustedRegistries: env заменяет список целиком (дефолтный Gitea-реестр не дополняется)', () => {
    const cfg = applyObjectEnvOverrides(
      { ...defaultConfig, plugins: { ...defaultConfig.plugins } },
      { SYNTH_PLUGINS_TRUSTED_REGISTRIES: 'https://registry.example.com/npm' },
    );
    const plugins = (cfg as { plugins?: { trustedRegistries?: string[] } }).plugins;
    expect(plugins?.trustedRegistries).toEqual(['https://registry.example.com/npm']);
    expect(plugins?.trustedRegistries).not.toContain('https://git.itphx.ru/api/packages/itphx/npm');
  });

  // ADR-076: таймауты сетевых git-операций (`SYNTH_GIT_*_TIMEOUT_MS`).
  it('применяет env-оверрайды git.cloneTimeoutMs/fetchTimeoutMs (секция создаётся)', () => {
    const cfg = applyEnvOverrides(makeConfig(), {
      SYNTH_GIT_CLONE_TIMEOUT_MS: '60000',
      SYNTH_GIT_FETCH_TIMEOUT_MS: '0',
    });

    expect(cfg.git).toEqual({ cloneTimeoutMs: 60_000, fetchTimeoutMs: 0 });
  });

  // Таймауты git-тулов по классу операции (локальные изменяющие / сетевые).
  it('применяет env-оверрайды git.localTimeoutMs/git.networkTimeoutMs', () => {
    const cfg = applyEnvOverrides(makeConfig(), {
      SYNTH_GIT_LOCAL_TIMEOUT_MS: '90000',
      SYNTH_GIT_NETWORK_TIMEOUT_MS: '0',
    });

    expect(cfg.git).toEqual({ localTimeoutMs: 90_000, networkTimeoutMs: 0 });
  });

  it('git.localTimeoutMs: невалидное число → warn + игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_GIT_LOCAL_TIMEOUT_MS: 'soon' });

    expect(cfg.git).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('SYNTH_GIT_LOCAL_TIMEOUT_MS');
  });

  it('git.*: невалидное число → warn + игнор (секция не появляется)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(makeConfig(), { SYNTH_GIT_CLONE_TIMEOUT_MS: 'soon' });

    expect(cfg.git).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('SYNTH_GIT_CLONE_TIMEOUT_MS');
  });
});

/**
 * ADR-115: csv-оверрайд семейств вложений (`SYNTH_ATTACHMENTS_MODALITIES`).
 */
describe('attachments modalities env (ADR-115)', () => {
  function makeConfig(): Record<string, unknown> {
    return {
      attachments: {
        enabled: true,
        modalities: { image: true, pdf: true, audio: true, video: true },
        allowedMimePrefixes: ['image/'],
        gcDays: 30,
      },
    };
  }

  it('parseAttachmentsModalities: перечисленные включены, остальные выключены', () => {
    expect(parseAttachmentsModalities('image,audio')).toEqual({
      image: true,
      pdf: false,
      audio: true,
      video: false,
    });
    expect(parseAttachmentsModalities(' IMAGE , pdf ')).toEqual({
      image: true,
      pdf: true,
      audio: false,
      video: false,
    });
  });

  it('parseAttachmentsModalities: мусор → undefined, неизвестные элементы пропускаются', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseAttachmentsModalities('nope')).toBeUndefined();
    expect(parseAttachmentsModalities('image,nope')).toEqual({
      image: true,
      pdf: false,
      audio: false,
      video: false,
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('applyObjectEnvOverrides заменяет modalities целиком, прочие ключи сохраняются', () => {
    const cfg = applyObjectEnvOverrides(makeConfig(), {
      [ATTACHMENTS_MODALITIES_ENV]: 'image,pdf',
    });
    expect(cfg.attachments).toEqual({
      enabled: true,
      modalities: { image: true, pdf: true, audio: false, video: false },
      allowedMimePrefixes: ['image/'],
      gcDays: 30,
    });
  });

  it('пустое/невалидное значение env — секция не меняется', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const empty = applyObjectEnvOverrides(makeConfig(), { [ATTACHMENTS_MODALITIES_ENV]: '' });
    expect((empty.attachments as Record<string, unknown>).modalities).toEqual({
      image: true,
      pdf: true,
      audio: true,
      video: true,
    });
    const invalid = applyObjectEnvOverrides(makeConfig(), { [ATTACHMENTS_MODALITIES_ENV]: 'nope' });
    expect((invalid.attachments as Record<string, unknown>).modalities).toEqual({
      image: true,
      pdf: true,
      audio: true,
      video: true,
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

/**
 * ADR-115: пределы числа активных chunked-загрузок — собственные env-ключи
 * (`maxActiveUploadsPerSession`/`maxActiveUploads`).
 */
describe('attachments chunked upload count env (ADR-115)', () => {
  it('SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS[_PER_SESSION] применяются', () => {
    const cfg = applyEnvOverrides(
      { attachments: { enabled: true } },
      {
        SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS_PER_SESSION: '4',
        SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS: '32',
      },
    );
    expect(cfg.attachments).toMatchObject({
      enabled: true,
      maxActiveUploadsPerSession: 4,
      maxActiveUploads: 32,
    });
  });

  it('нечисловое значение (мусор/Infinity) → warn + игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(
      { attachments: { maxActiveUploadsPerSession: 16, maxActiveUploads: 256 } },
      {
        SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS_PER_SESSION: 'abc',
        SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS: 'Infinity',
      },
    );
    expect(cfg.attachments).toEqual({ maxActiveUploadsPerSession: 16, maxActiveUploads: 256 });
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

/**
 * Квота staging-загрузок на владельца (находка аудита раунда 4 §7) —
 * собственные env-ключи `SYNTH_ATTACHMENTS_MAX_STAGING_*_PER_OWNER`.
 */
describe('attachments staging quota env', () => {
  it('SYNTH_ATTACHMENTS_MAX_STAGING_*_PER_OWNER применяются', () => {
    const cfg = applyEnvOverrides(
      { attachments: { enabled: true } },
      {
        SYNTH_ATTACHMENTS_MAX_STAGING_BYTES_PER_OWNER: '1048576',
        SYNTH_ATTACHMENTS_MAX_STAGING_OBJECTS_PER_OWNER: '7',
      },
    );
    expect(cfg.attachments).toMatchObject({
      enabled: true,
      maxStagingBytesPerOwner: 1048576,
      maxStagingObjectsPerOwner: 7,
    });
  });

  it('0 — валидное значение (без ограничения)', () => {
    const cfg = applyEnvOverrides(
      { attachments: { maxStagingBytesPerOwner: 1024, maxStagingObjectsPerOwner: 5 } },
      {
        SYNTH_ATTACHMENTS_MAX_STAGING_BYTES_PER_OWNER: '0',
        SYNTH_ATTACHMENTS_MAX_STAGING_OBJECTS_PER_OWNER: '0',
      },
    );
    expect(cfg.attachments).toEqual({
      maxStagingBytesPerOwner: 0,
      maxStagingObjectsPerOwner: 0,
    });
  });

  it('нечисловое значение → warn + игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides(
      { attachments: { maxStagingBytesPerOwner: 1024, maxStagingObjectsPerOwner: 5 } },
      {
        SYNTH_ATTACHMENTS_MAX_STAGING_BYTES_PER_OWNER: 'abc',
        SYNTH_ATTACHMENTS_MAX_STAGING_OBJECTS_PER_OWNER: 'Infinity',
      },
    );
    expect(cfg.attachments).toEqual({
      maxStagingBytesPerOwner: 1024,
      maxStagingObjectsPerOwner: 5,
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

/**
 * ADR-052/O1: installer service-key'и из env (`SYNTH_BOOTSTRAP_SERVICE_KEYS`,
 * JSON). Секрет передаётся из env/Secret, а не из config.yaml.
 */
describe('applyObjectEnvOverrides (ADR-052/O1)', () => {
  function makeConfig(): Record<string, unknown> {
    return { security: { secretKey: '', bootstrapServiceKeys: [] } };
  }

  it('валидный JSON применяется в security.bootstrapServiceKeys', () => {
    const entries = [
      { label: 'addon-installer', secret: 'synth_svc_abc', scopes: ['addons:install'] },
      { label: 'telegram-consent', secret: 'synth_svc_def', scopes: ['users:read'], roles: ['USER'] },
    ];
    const cfg = applyObjectEnvOverrides(makeConfig(), {
      [BOOTSTRAP_SERVICE_KEYS_ENV]: JSON.stringify(entries),
    });
    expect((cfg.security as Record<string, unknown>).bootstrapServiceKeys).toEqual(entries);
  });

  it('пустая строка → тихий игнор (без warn)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyObjectEnvOverrides(makeConfig(), { [BOOTSTRAP_SERVICE_KEYS_ENV]: '' });
    expect((cfg.security as Record<string, unknown>).bootstrapServiceKeys).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('невалидный JSON → warn + игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyObjectEnvOverrides(makeConfig(), {
      [BOOTSTRAP_SERVICE_KEYS_ENV]: '{not json',
    });
    expect((cfg.security as Record<string, unknown>).bootstrapServiceKeys).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('неизвестный scope → warn + игнор (fail-soft)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyObjectEnvOverrides(makeConfig(), {
      [BOOTSTRAP_SERVICE_KEYS_ENV]: JSON.stringify([
        { label: 'bad', secret: 'synth_svc_x', scopes: ['nope:nope'] },
      ]),
    });
    expect((cfg.security as Record<string, unknown>).bootstrapServiceKeys).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('пустой label → warn + игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyObjectEnvOverrides(makeConfig(), {
      [BOOTSTRAP_SERVICE_KEYS_ENV]: JSON.stringify([
        { label: '  ', secret: 'synth_svc_x', scopes: ['addons:install'] },
      ]),
    });
    expect((cfg.security as Record<string, unknown>).bootstrapServiceKeys).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('env не задан → конфиг не меняется', () => {
    const cfg = makeConfig();
    const out = applyObjectEnvOverrides(cfg, {});
    expect(out).toBe(cfg);
  });

  it('не мутирует исходную секцию security (клонирование)', () => {
    const cfg = makeConfig();
    const original = cfg.security as Record<string, unknown>;
    applyObjectEnvOverrides(cfg, {
      [BOOTSTRAP_SERVICE_KEYS_ENV]: JSON.stringify([
        { label: 'k', secret: 'synth_svc_x', scopes: ['addons:install'] },
      ]),
    });
    expect(original.bootstrapServiceKeys).toEqual([]);
    expect(cfg.security).not.toBe(original);
  });
});

/**
 * ADR-105 (Ф3): каталог OAuth-провайдеров из env (`SYNTH_OAUTH_PROVIDERS`,
 * JSON). Описания провайдеров — данные (endpoint'ы, `client_id`, scope'ы);
 * секрета в каталоге нет (инвариант 13) — `client_secret` только env/файл.
 */
describe('applyObjectEnvOverrides — oauth.providers (ADR-105 Ф3)', () => {
  function makeConfig(): Record<string, unknown> {
    return { oauth: { providers: {} } };
  }

  function providersOf(cfg: Record<string, unknown>): Record<string, unknown> {
    return ((cfg.oauth as Record<string, unknown>).providers ?? {}) as Record<string, unknown>;
  }

  const github = {
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    clientId: 'synth-client',
    scopes: ['repo'],
  };

  it('валидный JSON применяется в oauth.providers', () => {
    const cfg = applyObjectEnvOverrides(makeConfig(), {
      [OAUTH_PROVIDERS_ENV]: JSON.stringify({ github }),
    });
    expect(providersOf(cfg)).toEqual({ github });
  });

  it('провайдер из env заменяет одноимённого из config.yaml, остальные сохраняются', () => {
    const cfg: Record<string, unknown> = {
      oauth: { providers: { github: { clientId: 'old' }, gitlab: { clientId: 'keep' } } },
    };
    const out = applyObjectEnvOverrides(cfg, {
      [OAUTH_PROVIDERS_ENV]: JSON.stringify({ github }),
    });
    expect(providersOf(out).github).toEqual(github);
    expect(providersOf(out).gitlab).toEqual({ clientId: 'keep' });
  });

  it('пустая строка → тихий игнор (без warn)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyObjectEnvOverrides(makeConfig(), { [OAUTH_PROVIDERS_ENV]: '' });
    expect(providersOf(cfg)).toEqual({});
    expect(warn).not.toHaveBeenCalled();
  });

  it('невалидный JSON → warn + игнор (доступы просто не обновятся)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyObjectEnvOverrides(makeConfig(), {
      [OAUTH_PROVIDERS_ENV]: '{not json',
    });
    expect(providersOf(cfg)).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(OAUTH_PROVIDERS_ENV);
  });

  it('набор не проходит валидацию → warn + игнор (fail-soft)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyObjectEnvOverrides(makeConfig(), {
      [OAUTH_PROVIDERS_ENV]: JSON.stringify({ github: { authorizeUrl: 'https://x' } }),
    });
    expect(providersOf(cfg)).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('env не задан → каталог не меняется', () => {
    const cfg = makeConfig();
    const out = applyObjectEnvOverrides(cfg, {});
    expect(providersOf(out)).toEqual({});
  });
});

describe('SYNTH_API_KEY_ROLES — роли пользователя единого API-ключа (аудит F5)', () => {
  it('csv применяется в auth.apiKeyRoles (регистр/пробелы не важны)', () => {
    const cfg = applyObjectEnvOverrides(
      { auth: { apiKeyRoles: ['USER'] } },
      { SYNTH_API_KEY_ROLES: ' admin, USER ' },
    );
    expect((cfg.auth as { apiKeyRoles: string[] }).apiKeyRoles).toEqual(['ADMIN', 'USER']);
  });

  it('неизвестная роль → ошибка конфигурации (fail-closed, не warn+игнор)', () => {
    expect(() => applyObjectEnvOverrides({}, { SYNTH_API_KEY_ROLES: 'ADMIN,ROOT' })).toThrow(
      /SYNTH_API_KEY_ROLES.*ROOT/,
    );
  });

  it('пустой список → ошибка конфигурации', () => {
    expect(() => applyObjectEnvOverrides({}, { SYNTH_API_KEY_ROLES: ' , ' })).toThrow(
      /SYNTH_API_KEY_ROLES/,
    );
  });

  it('env не задан / пустая строка → конфиг не меняется', () => {
    const withKey = { auth: { apiKeyRoles: ['LEAD'] } };
    expect(applyObjectEnvOverrides(withKey, {})).toEqual(withKey);
    expect(applyObjectEnvOverrides(withKey, { SYNTH_API_KEY_ROLES: '' })).toEqual(withKey);
  });

  it('parseApiKeyRoles: дубликаты схлопываются', () => {
    expect(parseApiKeyRoles('LEAD,lead,USER')).toEqual(['LEAD', 'USER']);
  });
});

describe('llmGateway.enabled env (F4, аудит S1)', () => {
  it('имя переменной — SYNTH_LLM_GATEWAY_ENABLED', () => {
    expect(envOverrideName({ section: 'llmGateway', key: 'enabled', type: 'boolean' })).toBe(
      'SYNTH_LLM_GATEWAY_ENABLED',
    );
  });

  it('применяется к вложенной секции llmGateway', () => {
    const cfg = applyEnvOverrides(
      { llmGateway: { enabled: true, inputMode: 'obfuscate' } },
      { SYNTH_LLM_GATEWAY_ENABLED: 'false' },
    );
    expect((cfg.llmGateway as { enabled: boolean }).enabled).toBe(false);
    expect((cfg.llmGateway as { inputMode: string }).inputMode).toBe('obfuscate');
  });

  it('невалидное значение → warn + игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = applyEnvOverrides({ llmGateway: { enabled: true } }, { SYNTH_LLM_GATEWAY_ENABLED: 'nope' });
    expect((cfg.llmGateway as { enabled: boolean }).enabled).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('security.commandPolicy env (PROP-136b)', () => {
  it('применяет SYNTH_COMMAND_POLICY_* в security.commandPolicy', () => {
    const config: Record<string, unknown> = {
      security: {
        commandPolicy: { enabled: false, provider: 'http', url: '', failMode: 'open' },
      },
    };
    const result = applyObjectEnvOverrides(config, {
      SYNTH_COMMAND_POLICY_ENABLED: 'true',
      SYNTH_COMMAND_POLICY_PROVIDER: 'opa',
      SYNTH_COMMAND_POLICY_URL: ' http://policy.local ',
      SYNTH_COMMAND_POLICY_TOKEN: '/etc/synth/policy.token',
      SYNTH_COMMAND_POLICY_FAIL_MODE: 'closed',
      SYNTH_COMMAND_POLICY_TIMEOUT_MS: '3500',
      SYNTH_COMMAND_POLICY_OPA_PATH: '/v1/data/custom/decision',
    });
    expect((result['security'] as Record<string, unknown>)['commandPolicy']).toEqual({
      enabled: true,
      provider: 'opa',
      url: 'http://policy.local',
      failMode: 'closed',
      tokenSecret: '/etc/synth/policy.token',
      timeoutMs: 3_500,
      opaPath: '/v1/data/custom/decision',
    });
  });

  it('пустые переменные — «не задано» (дефолты сохраняются)', () => {
    const config: Record<string, unknown> = { security: {} };
    applyObjectEnvOverrides(config, { SYNTH_COMMAND_POLICY_URL: '   ' });
    expect((config['security'] as Record<string, unknown>)['commandPolicy']).toBeUndefined();
  });

  it('невалидные значения — ошибка загрузки (fail-closed, не warn+игнор)', () => {
    expect(() =>
      applyObjectEnvOverrides({ security: {} }, { SYNTH_COMMAND_POLICY_ENABLED: 'maybe' }),
    ).toThrow(/SYNTH_COMMAND_POLICY_ENABLED/);
    expect(() =>
      applyObjectEnvOverrides({ security: {} }, { SYNTH_COMMAND_POLICY_PROVIDER: 'off' }),
    ).toThrow(/SYNTH_COMMAND_POLICY_PROVIDER/);
    expect(() =>
      applyObjectEnvOverrides({ security: {} }, { SYNTH_COMMAND_POLICY_FAIL_MODE: 'deny' }),
    ).toThrow(/SYNTH_COMMAND_POLICY_FAIL_MODE/);
    expect(() =>
      applyObjectEnvOverrides({ security: {} }, { SYNTH_COMMAND_POLICY_TIMEOUT_MS: '0' }),
    ).toThrow(/SYNTH_COMMAND_POLICY_TIMEOUT_MS/);
    expect(() =>
      applyObjectEnvOverrides({ security: {} }, { SYNTH_COMMAND_POLICY_TIMEOUT_MS: '1.5' }),
    ).toThrow(/SYNTH_COMMAND_POLICY_TIMEOUT_MS/);
  });
});
