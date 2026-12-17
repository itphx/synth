import { describe, it, expect } from 'vitest';
import { defaultConfig } from './defaults.js';
import { defaultExecutionConcurrency } from './execution.js';

describe('defaultConfig', () => {
  it('содержит все обязательные секции', () => {
    expect(defaultConfig).toHaveProperty('server');
    expect(defaultConfig).toHaveProperty('storage');
    expect(defaultConfig).toHaveProperty('execution');
    expect(defaultConfig).toHaveProperty('auth');
    expect(defaultConfig).toHaveProperty('llm');
    expect(defaultConfig).toHaveProperty('core');
    expect(defaultConfig).toHaveProperty('runner');
    expect(defaultConfig).toHaveProperty('ui');
    expect(defaultConfig).toHaveProperty('i18n');
    expect(defaultConfig).toHaveProperty('logging');
    expect(defaultConfig).toHaveProperty('tsm');
    expect(defaultConfig).toHaveProperty('context');
    expect(defaultConfig).toHaveProperty('summarization');
    expect(defaultConfig).toHaveProperty('events');
    expect(defaultConfig).toHaveProperty('scheduler');
    expect(defaultConfig).toHaveProperty('decision');
    expect(defaultConfig).toHaveProperty('metrics');
    expect(defaultConfig).toHaveProperty('terminal');
    expect(defaultConfig).toHaveProperty('questions');
    expect(defaultConfig).toHaveProperty('agents');
    expect(defaultConfig).toHaveProperty('attachments');
    expect(defaultConfig).toHaveProperty('session');
  });

  it('auth.oidc по умолчанию НЕ задан — секции групп (ADR-140) нет, пока нет oidc', () => {
    expect(defaultConfig.auth.oidc).toBeUndefined();
    expect(defaultConfig.auth.oidc?.groups).toBeUndefined();
  });

  it('session.autoTitle по умолчанию: включён, приветствие откладывает имя, 2 попытки, порог 30 символов', () => {
    expect(defaultConfig.session.autoTitle).toEqual({
      enabled: true,
      deferOnChatter: true,
      maxAttempts: 2,
      minSignalChars: 30,
    });
  });

  it('attachments по умолчанию: включены, все семейства, 100 МиБ на файл, 10 файлов, 1 ГиБ на сессию, GC 30 дней (ADR-115)', () => {
    expect(defaultConfig.attachments).toEqual({
      enabled: true,
      modalities: { image: true, pdf: true, audio: true, video: true },
      maxBytesPerFile: 100 * 1024 * 1024,
      maxFilesPerMessage: 10,
      maxBytesPerSession: 1024 * 1024 * 1024,
      allowedMimePrefixes: ['image/', 'audio/', 'video/', 'application/pdf', 'text/'],
      workspaceFallback: true,
      // ADR-115: модели обработки по модальностям не назначены (обработка не настроена).
      modalityModels: {},
      gcDays: 30,
      // ADR-115: сжатие — только на границе отправки провайдеру (оригинал в blob).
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
      // ADR-115: серверные миниатюры для UI.
      thumbnail: { enabled: true, maxWidthPx: 512 },
      // ADR-115: размер части chunked-загрузки.
      maxChunkBytes: 8 * 1024 * 1024,
      // ADR-115: пределы числа незавершённых chunked-загрузок.
      maxActiveUploadsPerSession: 16,
      maxActiveUploads: 256,
      // Квота staging-загрузок на владельца (находка аудита раунда 4 §7).
      maxStagingBytesPerOwner: 1024 * 1024 * 1024,
      maxStagingObjectsPerOwner: 500,
    });
  });

  it('context.defaults по умолчанию: сжатие включено (compaction)', () => {
    expect(defaultConfig.context.defaults).toEqual({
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
  });

  it('context.stickyNotes по умолчанию: 50 заметок, 2000 символов', () => {
    expect(defaultConfig.context.stickyNotes).toEqual({ maxCount: 50, maxChars: 2000 });
  });

  it('questions по умолчанию: без таймаута ответа, retention 14 дней (этап 1 roadmap 0.13)', () => {
    expect(defaultConfig.questions).toEqual({ timeoutMs: 0, retentionDays: 14 });
  });

  it('permission.askTimeoutMs по умолчанию — 5 минут (подтверждение не должно истекать за 30 с, T9)', () => {
    expect(defaultConfig.permission).toEqual({ rules: {}, askTimeoutMs: 300_000 });
  });

  it('background по умолчанию: 2 саб-агента, 5 процессов, 10 идущих прогонов, лог 10 МиБ (PROP-096/PROP-097)', () => {
    expect(defaultConfig.background).toEqual({
      enabled: true,
      maxSubagentsPerSession: 2,
      maxProcessesPerSession: 5,
      maxRunsPerSession: 10,
      logMaxBytes: 10_485_760,
      retentionDays: 7,
    });
  });

  it('agents по умолчанию: предохранитель бюджета саб-агента 150k токенов, глубина вложенности 1', () => {
    expect(defaultConfig.agents).toEqual({ subagentMaxInputTokens: 0, subagentDepth: 1 });
  });

  it('recovery по умолчанию: автовосстановление включено, 3 попытки на ход, crash-loop 3/10 мин (ADR-149)', () => {
    expect(defaultConfig.recovery).toEqual({
      autoResume: true,
      maxAttempts: 3,
      crashLoop: {
        windowMinutes: 10,
        maxRestarts: 3,
      },
    });
  });

  it('limits по умолчанию: 10 тяжёлых операций с сессиями в минуту', () => {
    expect(defaultConfig.limits).toEqual({ sessionOpsPerMinute: 10 });
  });

  it('llm.defaultProvider и llm.defaultModel — пустые строки (зона админа)', () => {
    expect(defaultConfig.llm.defaultProvider).toBe('');
    expect(defaultConfig.llm.defaultModel).toBe('');
  });

  it('llm.maxRetries по умолчанию 3 (границы 0..10 — в схеме, пакет «индивидуальные параметры провайдера»)', () => {
    expect(defaultConfig.llm.maxRetries).toBe(3);
  });

  it('llm.cache по умолчанию auto (ADR-070)', () => {
    expect(defaultConfig.llm.cache).toBe('auto');
  });

  it('llm.maxTokens по умолчанию 32768 (лимит вывода новых сессий)', () => {
    expect(defaultConfig.llm.maxTokens).toBe(32768);
  });

  it('tools.policy по умолчанию auto (ADR-071 §2.3)', () => {
    expect(defaultConfig.tools.policy).toBe('auto');
  });

  it('mcp.policy по умолчанию auto (ADR-071 §2.3)', () => {
    expect(defaultConfig.mcp.policy).toBe('auto');
  });

  it('tools.disabled по умолчанию пусто (ADR-071 §2.6)', () => {
    expect(defaultConfig.tools.disabled).toEqual({ capabilities: [], tools: [] });
  });

  it('tools: общий предел вывода по умолчанию 2000 строк / 51200 байт', () => {
    expect(defaultConfig.tools.outputMaxLines).toBe(2000);
    expect(defaultConfig.tools.outputMaxBytes).toBe(51_200);
  });

  it('skills по умолчанию пусты (paths/urls), inlineShell выключен (ADR-126)', () => {
    expect(defaultConfig.skills).toEqual({
      paths: [], urls: [], trustedProjectDirs: [], inlineShell: false, toolsets: {},
    });
  });

  it('commands по умолчанию: bundle-wins, лимиты, пустые paths (ADR-126 §1)', () => {
    expect(defaultConfig.commands).toEqual({
      paths: [],
      bundlesPath: 'skill-bundles',
      conflict: { mode: 'bundle-wins', namespacePrefix: false },
      maxArgumentsLength: 10_000,
      maxRenderedBytes: 200_000,
    });
  });

  it('instructions: enabled, claudeCompat, кап от окна, пустые sources (ADR-069)', () => {
    expect(defaultConfig.instructions.enabled).toBe(true);
    expect(defaultConfig.instructions.claudeCompat).toBe(true);
    expect(defaultConfig.instructions.contextCompat).toBe(false);
    expect(defaultConfig.instructions.maxChars).toBe(10_000);
    expect(defaultConfig.instructions.totalMaxChars).toBe(524_288);
    expect(defaultConfig.instructions.windowRatio).toBe(0.06);
    expect(defaultConfig.instructions.minChars).toBe(20_000);
    expect(defaultConfig.instructions.maxCharsCeiling).toBe(500_000);
    expect(defaultConfig.instructions.sources).toEqual([]);
    expect(defaultConfig.instructions.excludeProjects).toEqual([]);
    expect(defaultConfig.instructions.allowInstallTreeFallback).toBe(false);
    expect(defaultConfig.instructions.lazy.enabled).toBe(true);
    expect(defaultConfig.instructions.lazy.maxAncestors).toBe(5);
    expect(defaultConfig.instructions.lazy.maxChars).toBe(3_000);
    expect(defaultConfig.instructions.fetch).toEqual({ timeoutMs: 5_000, cacheTtlSec: 3_600, maxBytes: 262_144 });
  });

  it('core.port == 4300', () => {
    expect(defaultConfig.core.port).toBe(4300);
  });

  it('core.apiKey — пустая строка', () => {
    expect(defaultConfig.core.apiKey).toBe('');
  });

  it('runner.enginePorts содержит стандартные порты', () => {
    expect(defaultConfig.runner.enginePorts).toEqual({
      opencode: 4100,
      cline: 4200,
      synth: 4300,
    });
  });

  it('logging.groups содержит все ожидаемые группы', () => {
    expect(defaultConfig.logging.groups).toHaveProperty('ORCHESTRATOR');
    expect(defaultConfig.logging.groups).toHaveProperty('CHAT_STREAM');
  });

  it('context.enabledFiles содержит стандартные файлы', () => {
    expect(defaultConfig.context.enabledFiles).toContain('SOUL.md');
    expect(defaultConfig.context.enabledFiles).toContain('COMPANY.md');
    expect(defaultConfig.context.enabledFiles).toContain('ABOUT.md');
  });

  it('context.windowPolicy по умолчанию warn (ограничение окна — opt-in)', () => {
    expect(defaultConfig.context.windowPolicy).toBe('warn');
  });

  it('tsm.maxIterations == 50', () => {
    expect(defaultConfig.tsm.maxIterations).toBe(50);
  });

  it('storage.defaultWorkspace — пустая строка (резолвится от dataDir в рантайме)', () => {
    expect(defaultConfig.storage.defaultWorkspace).toBe('');
  });

  it('storage.maxUploadBytes по умолчанию 100 МиБ (config/env-настраиваемый лимит загрузки)', () => {
    expect(defaultConfig.storage.maxUploadBytes).toBe(100 * 1024 * 1024);
  });

  it('storage.maxReadBytes по умолчанию 5 МиБ (config/env-настраиваемый лимит чтения)', () => {
    expect(defaultConfig.storage.maxReadBytes).toBe(5 * 1024 * 1024);
  });

  it('storage.maxPreviewBytes по умолчанию 100 МиБ (config/env-настраиваемый лимит предпросмотра)', () => {
    expect(defaultConfig.storage.maxPreviewBytes).toBe(100 * 1024 * 1024);
  });

  it('storage.backend по умолчанию file, postgres пуст, degradedMode не материализуется (ADR-096, A1)', () => {
    expect(defaultConfig.storage.backend).toBe('file');
    expect(defaultConfig.storage.postgres).toEqual({});
    // A1 «Старт без БД»: неявный fallback убран — ключ устарел и в дефолтах
    // намеренно отсутствует (`resolveDegradedMode` всё равно даёт 'fallback-file').
    expect(defaultConfig.storage.degradedMode).toBeUndefined();
    expect(defaultConfig.storage.fallbackDir).toBe('');
  });

  it('execution по умолчанию: inline, без адресов, 30 с, fail, concurrency = число CPU (ADR-077)', () => {
    expect(defaultConfig.execution.mode).toBe('inline');
    expect(defaultConfig.execution.remote.url).toEqual([]);
    expect(defaultConfig.execution.remote.timeoutMs).toBe(30_000);
    expect(defaultConfig.execution.remote.failMode).toBe('fail');
    expect(defaultConfig.execution.remote.tokenSecret).toBe('');
    expect(defaultConfig.execution.remote.concurrency).toBe(defaultExecutionConcurrency());
    // Browser-пул: свой профиль (не `defaultProfile`) и имя MCP-сервера браузера.
    expect(defaultConfig.execution.remote.browserProfile).toBe('browser');
    // PROP-135 (браузерный контур): явного каталога нет — эффективный
    // каталог равен `[browserProfile]`.
    expect(defaultConfig.execution.remote.browserProfiles).toEqual([]);
    expect(defaultConfig.execution.remote.browserMcpServer).toBe('playwright-mcp');
    // Таймаут одного вызова браузерного MCP-инструмента (2 мин).
    expect(defaultConfig.execution.remote.browserTimeoutMs).toBe(120_000);
  });

  it('summarization.promptFile == SUMMARIZER', () => {
    expect(defaultConfig.summarization.promptFile).toBe('SUMMARIZER');
  });

  it('security.secretKey по умолчанию пуст (ADR-076: файл master.key)', () => {
    expect(defaultConfig.security.secretKey).toBe('');
  });

  it('security.bootstrapServiceKeys по умолчанию пуст (ADR-052/O1)', () => {
    expect(defaultConfig.security.bootstrapServiceKeys).toEqual([]);
  });

  it('events по умолчанию: enabled, bound, 24h, 30 дней, все источники, dedup memory (ADR-089)', () => {
    expect(defaultConfig.events).toEqual({
      enabled: true,
      defaultMode: 'bound',
      ephemeralTtl: '24h',
      journalRetentionDays: 30,
      allowedSources: [],
      dedupStore: 'memory',
      unknownAgentTemplate: 'drop',
      keyRateLimitPerMinute: 0,
      decisionRouting: false,
      autoBind: false,
      autoBindAgentTemplate: '',
      identityMap: {},
    });
  });

  it('scheduler по умолчанию: enabled, тик 60 c, catch-up skip, retention 30, OFF-флаги (ADR-051)', () => {
    expect(defaultConfig.scheduler).toEqual({
      enabled: true,
      tickSec: 60,
      catchUp: 'skip',
      jobRetentionDays: 30,
      leaderElection: 'none',
      crossProcessLocks: false,
    });
  });

  it('decision по умолчанию: выключен, провайдер/модель пусты, порог 0.6, эскалация пуста (ADR-084)', () => {
    expect(defaultConfig.decision).toEqual({
      enabled: false,
      provider: '',
      model: '',
      confidenceThreshold: 0.6,
      escalationProvider: '',
      escalationModel: '',
    });
  });

  it('oauth по умолчанию: каталог OAuth-провайдеров пуст (ADR-105 Ф3)', () => {
    expect(defaultConfig.oauth).toEqual({ providers: {} });
  });

  it('analytics по умолчанию: retention суточных роллапов 400 дней (ADR-102)', () => {
    expect(defaultConfig.analytics).toEqual({
      retentionDays: 400,
    });
  });

  it('git по умолчанию: таймауты clone/fetch — 5 минут (ADR-076)', () => {
    expect(defaultConfig.git).toEqual({
      cloneTimeoutMs: 300_000,
      fetchTimeoutMs: 300_000,
      // Таймауты git-тулов по классу операции: локальные — 2 минуты,
      // сетевые (push/pull) — 5 минут.
      localTimeoutMs: 120_000,
      networkTimeoutMs: 300_000,
    });
  });

  it('metrics по умолчанию выключены (ADR-094: /metrics → 404)', () => {
    expect(defaultConfig.metrics).toEqual({ enabled: false });
  });

  it('terminal: секция есть, флаг не задан — дефолт `enabled: true` живёт в резолвере ядра (PROP-132)', () => {
    // «Не задано в config.yaml» отличается от «явно задано» — по этому
    // различаются источники значения в API (`config` против `default`).
    expect(defaultConfig.terminal).toEqual({});
  });

  it('plugins по умолчанию: включены, runtime-install deny, trust-floor trusted, исполнение кода выключено (ADR-090 Ф0/Ф1)', () => {
    expect(defaultConfig.plugins).toEqual({
      // ADR-090: npm-реестр плагинов и список доверенных реестров.
      registry: 'https://registry.npmjs.org',
      // ADR-161: по умолчанию доверенный реестр — наш Gitea npm.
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
      // ADR-090 (Ф3б): бюджет времени фильтра.
      llmFilterTimeoutMs: 1000,
      // Ф5в: managed deploy-time — дефолтный каталог образных бандлов
      // (низший приоритет: config.yaml и env его перекрывают).
      deployDir: '/opt/synth/plugins',
      deployTrust: 'trusted',
      managedReadonly: true,
      // ADR-090 (WP-F): эмбеддинги не сконфигурированы (пусто — вызов
      // `facade.embed` бросает `plugin.embedding_not_configured`).
      embeddingProvider: '',
      embeddingModel: '',
      // ADR-160: провайдер памяти по умолчанию не задан (памяти нет).
      memory: { defaultProvider: '' },
      // Ф7: серверная политика гибрида — по умолчанию сервер не ограничивает.
      hybrid: { mode: 'off', allow: [] },
    });
  });
});
