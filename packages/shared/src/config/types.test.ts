import { describe, it, expect } from 'vitest';
import { authConfigSchema, mcpServerConfigSchema, toolsConfigSchema, mcpNetworkPolicySchema, mcpConfigSchema, skillsConfigSchema, instructionsConfigSchema, instructionSourceConfigSchema, executionConfigSchema, pluginsConfigSchema, pluginsHybridConfigSchema, questionsConfigSchema, backgroundConfigSchema, recoveryConfigSchema, attachmentsConfigSchema, gitConfigSchema, agentsConfigSchema, limitsConfigSchema, llmConfigSchema, contextConfigSchema, storageConfigSchema, postgresStorageConfigSchema, commandPolicyConfigSchema, securityConfigSchema, synthConfigSchema } from './types.js';
import { defaultConfig } from './defaults.js';
import { DEFAULT_MCP_PRIVATE_CIDRS, normalizePluginRegistry } from '../types/index.js';

describe('postgresStorageConfigSchema — startupWaitMs (A1 «Старт без БД»)', () => {
  it('ключ необязателен; `0` (не ждать) — валидное значение', () => {
    expect(postgresStorageConfigSchema.parse({}).startupWaitMs).toBeUndefined();
    expect(postgresStorageConfigSchema.parse({ startupWaitMs: 0 }).startupWaitMs).toBe(0);
    expect(postgresStorageConfigSchema.parse({ startupWaitMs: 60_000 }).startupWaitMs).toBe(60_000);
    // Потолок — 1 ч (как `MAX_POSTGRES_STARTUP_WAIT_MS`).
    expect(postgresStorageConfigSchema.safeParse({ startupWaitMs: 3_600_000 }).success).toBe(true);
    expect(postgresStorageConfigSchema.safeParse({ startupWaitMs: 3_600_001 }).success).toBe(false);
  });

  it('негативные и нецелые значения — ошибка схемы', () => {
    expect(postgresStorageConfigSchema.safeParse({ startupWaitMs: -1 }).success).toBe(false);
    expect(postgresStorageConfigSchema.safeParse({ startupWaitMs: -60_000 }).success).toBe(false);
    expect(postgresStorageConfigSchema.safeParse({ startupWaitMs: 1.5 }).success).toBe(false);
    expect(postgresStorageConfigSchema.safeParse({ startupWaitMs: '60000' }).success).toBe(false);
  });

  it('секция storage прокидывает ключ (config.yaml `storage.postgres.startupWaitMs`)', () => {
    const parsed = storageConfigSchema.parse({ postgres: { startupWaitMs: 12_000 } });
    expect(parsed.postgres.startupWaitMs).toBe(12_000);
    expect(storageConfigSchema.safeParse({ postgres: { startupWaitMs: -5 } }).success).toBe(false);
  });
});

describe('storageConfigSchema — лимиты чтения/предпросмотра', () => {
  it('maxPreviewBytes необязателен; в границах 1024…512 МиБ', () => {
    expect(storageConfigSchema.parse({}).maxPreviewBytes).toBeUndefined();
    expect(storageConfigSchema.parse({ maxPreviewBytes: 1024 }).maxPreviewBytes).toBe(1024);
    expect(storageConfigSchema.parse({ maxPreviewBytes: 512 * 1024 * 1024 }).maxPreviewBytes)
      .toBe(512 * 1024 * 1024);
    expect(storageConfigSchema.safeParse({ maxPreviewBytes: 1023 }).success).toBe(false);
    expect(storageConfigSchema.safeParse({ maxPreviewBytes: 512 * 1024 * 1024 + 1 }).success).toBe(false);
    expect(storageConfigSchema.safeParse({ maxPreviewBytes: 1.5 }).success).toBe(false);
  });

  it('maxReadBytes — прежние границы не изменились', () => {
    expect(storageConfigSchema.parse({}).maxReadBytes).toBeUndefined();
    expect(storageConfigSchema.safeParse({ maxReadBytes: 1023 }).success).toBe(false);
    expect(storageConfigSchema.safeParse({ maxReadBytes: 1024 }).success).toBe(true);
  });
});

describe('contextConfigSchema (context.defaults)', () => {
  it('defaults отсутствует → сжатие включено (compaction)', () => {
    expect(contextConfigSchema.parse({}).defaults).toEqual({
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

  it('явные значения перекрывают дефолты, остальные добираются схемой', () => {
    const parsed = contextConfigSchema.parse({
      defaults: { contextOptimization: 'summarization', summarizeAfterN: 4 },
    });
    expect(parsed.defaults.contextOptimization).toBe('summarization');
    expect(parsed.defaults.summarizeAfterN).toBe(4);
    expect(parsed.defaults.slidingWindowMessageLimit).toBe(10);
  });

  it('stickyNotes: дефолты 50/2000 и границы 1..1000 / 1..100000', () => {
    expect(contextConfigSchema.parse({}).stickyNotes).toEqual({ maxCount: 50, maxChars: 2000 });
    expect(contextConfigSchema.parse({ stickyNotes: { maxCount: 1, maxChars: 1 } }).stickyNotes)
      .toEqual({ maxCount: 1, maxChars: 1 });
    expect(contextConfigSchema.safeParse({ stickyNotes: { maxCount: 0 } }).success).toBe(false);
    expect(contextConfigSchema.safeParse({ stickyNotes: { maxCount: 1001 } }).success).toBe(false);
    expect(contextConfigSchema.safeParse({ stickyNotes: { maxChars: 0 } }).success).toBe(false);
    expect(contextConfigSchema.safeParse({ stickyNotes: { maxChars: 100001 } }).success).toBe(false);
  });
});

describe('llmConfigSchema — лимит вывода по умолчанию', () => {
  it('дефолт 32768 (модели без maxOutputTokens и сессии с авто-лимитом)', () => {
    expect(llmConfigSchema.parse({}).maxTokens).toBe(32768);
  });

  it('0 = авто (дефолт ядра), верхняя граница 200000', () => {
    expect(llmConfigSchema.parse({ maxTokens: 0 }).maxTokens).toBe(0);
    expect(llmConfigSchema.parse({ maxTokens: 200_000 }).maxTokens).toBe(200_000);
    expect(llmConfigSchema.safeParse({ maxTokens: 200_001 }).success).toBe(false);
    expect(llmConfigSchema.safeParse({ maxTokens: 1.5 }).success).toBe(false);
  });
});

/**
 * Защита от зацикливания (`llm.doomLoop.mode`): дефолт — мягкий режим
 * (поведение до настройки), `hard` — терминальная остановка хода.
 */
describe('llmConfigSchema — maxRetries (пакет «индивидуальные параметры провайдера»)', () => {
  it('дефолт 3 (не менялся)', () => {
    expect(llmConfigSchema.parse({}).maxRetries).toBe(3);
    expect(synthConfigSchema.parse({}).llm.maxRetries).toBe(3);
  });

  it('0 — валидно («без ретраев»), 10 — верхняя граница', () => {
    expect(llmConfigSchema.parse({ maxRetries: 0 }).maxRetries).toBe(0);
    expect(llmConfigSchema.parse({ maxRetries: 10 }).maxRetries).toBe(10);
  });

  it('отвергает -1/11/не-целое (zod-ошибка, fail-closed)', () => {
    expect(llmConfigSchema.safeParse({ maxRetries: -1 }).success).toBe(false);
    expect(llmConfigSchema.safeParse({ maxRetries: 11 }).success).toBe(false);
    expect(llmConfigSchema.safeParse({ maxRetries: 1.5 }).success).toBe(false);
    expect(llmConfigSchema.safeParse({ maxRetries: '3' }).success).toBe(false);
  });
});

describe('llmConfigSchema — режим doom-loop', () => {
  it('дефолт soft (поведение не меняется без явной настройки)', () => {
    expect(llmConfigSchema.parse({}).doomLoop.mode).toBe('soft');
    expect(synthConfigSchema.parse({}).llm.doomLoop.mode).toBe('soft');
  });

  it('hard принимается, неизвестный режим — ошибка схемы (fail-closed)', () => {
    expect(llmConfigSchema.parse({ doomLoop: { mode: 'hard' } }).doomLoop.mode).toBe('hard');
    expect(llmConfigSchema.safeParse({ doomLoop: { mode: 'medium' } }).success).toBe(false);
  });
});

describe('mcpServerConfigSchema (ADR-071 §2.2)', () => {
  it('принимает optional description', () => {
    const parsed = mcpServerConfigSchema.parse({
      type: 'sse',
      url: 'http://localhost:8080/mcp',
      description: 'Мой MCP-сервер',
    });
    expect(parsed.description).toBe('Мой MCP-сервер');
  });

  it('description необязателен', () => {
    const parsed = mcpServerConfigSchema.parse({ type: 'stdio', command: 'node' });
    expect(parsed.description).toBeUndefined();
  });

  it('принимает HTTP-транспорт', () => {
    expect(mcpServerConfigSchema.parse({ type: 'http', url: 'https://x/mcp' }).type).toBe('http');
  });

  it('ADR-105 Ф0: принимает auth.kind=credential со ссылкой на доступ', () => {
    const parsed = mcpServerConfigSchema.parse({
      type: 'http',
      url: 'https://x/mcp',
      auth: { kind: 'credential', credentialId: 'extc_1' },
    });
    expect(parsed.auth).toEqual({ kind: 'credential', credentialId: 'extc_1' });
  });

  it('ADR-105 Ф0: старые записи без auth остаются валидными', () => {
    const parsed = mcpServerConfigSchema.parse({ type: 'stdio', command: 'node' });
    expect(parsed.auth).toBeUndefined();
  });

  it('ADR-105 Ф0: невалидный auth отклоняется (пустой credentialId/неизвестный kind)', () => {
    expect(
      mcpServerConfigSchema.safeParse({
        type: 'http',
        url: 'https://x/mcp',
        auth: { kind: 'credential', credentialId: '' },
      }).success,
    ).toBe(false);
    expect(
      mcpServerConfigSchema.safeParse({
        type: 'http',
        url: 'https://x/mcp',
        auth: { kind: 'header', credentialId: 'extc_1' },
      }).success,
    ).toBe(false);
  });
});

describe('mcpNetworkPolicySchema (ADR-071 §2.3.1)', () => {
  it('дефолт — deny приватных диапазонов + пустые exceptions', () => {
    const policy = mcpNetworkPolicySchema.parse({});
    expect(policy.mode).toBe('deny');
    expect(policy.list).toEqual([...DEFAULT_MCP_PRIVATE_CIDRS]);
    expect(policy.exceptions).toEqual([]);
  });

  it('mcpConfigSchema подставляет networkPolicy', () => {
    const parsed = mcpConfigSchema.parse({});
    expect(parsed.networkPolicy.mode).toBe('deny');
    expect(parsed.servers).toEqual({});
  });

  it('mcpConfigSchema: policy по умолчанию auto (ADR-071 §2.3)', () => {
    expect(mcpConfigSchema.parse({}).policy).toBe('auto');
  });

  it('mcpConfigSchema принимает available/consistency', () => {
    expect(mcpConfigSchema.parse({ policy: 'available' }).policy).toBe('available');
    expect(mcpConfigSchema.parse({ policy: 'consistency' }).policy).toBe('consistency');
  });

  it('mcpConfigSchema отклоняет неизвестную политику', () => {
    expect(mcpConfigSchema.safeParse({ policy: 'all' }).success).toBe(false);
  });

  it('принимает настраиваемую allow-политику', () => {
    const parsed = mcpNetworkPolicySchema.parse({ mode: 'allow', list: ['127.0.0.0/8'] });
    expect(parsed.mode).toBe('allow');
    expect(parsed.list).toEqual(['127.0.0.0/8']);
  });

  it('отклоняет неизвестный режим', () => {
    expect(mcpNetworkPolicySchema.safeParse({ mode: 'block' }).success).toBe(false);
  });
});

describe('toolsConfigSchema (ADR-071 §2.3)', () => {
  it('дефолт policy=auto', () => {
    expect(toolsConfigSchema.parse({}).policy).toBe('auto');
  });

  it('принимает available/auto', () => {
    expect(toolsConfigSchema.parse({ policy: 'available' }).policy).toBe('available');
    expect(toolsConfigSchema.parse({ policy: 'auto' }).policy).toBe('auto');
  });

  it('отклоняет неизвестную политику', () => {
    expect(toolsConfigSchema.safeParse({ policy: 'all' }).success).toBe(false);
  });

  it('дефолты общего предела вывода: 2000 строк / 51200 байт', () => {
    const parsed = toolsConfigSchema.parse({});
    expect(parsed.outputMaxLines).toBe(2000);
    expect(parsed.outputMaxBytes).toBe(51_200);
  });

  it('принимает заданные пределы вывода', () => {
    const parsed = toolsConfigSchema.parse({ outputMaxLines: 10, outputMaxBytes: 100 });
    expect(parsed.outputMaxLines).toBe(10);
    expect(parsed.outputMaxBytes).toBe(100);
  });

  it('отклоняет неположительные и нецелые пределы вывода', () => {
    expect(toolsConfigSchema.safeParse({ outputMaxLines: 0 }).success).toBe(false);
    expect(toolsConfigSchema.safeParse({ outputMaxLines: -1 }).success).toBe(false);
    expect(toolsConfigSchema.safeParse({ outputMaxLines: 1.5 }).success).toBe(false);
    expect(toolsConfigSchema.safeParse({ outputMaxBytes: 0 }).success).toBe(false);
    expect(toolsConfigSchema.safeParse({ outputMaxBytes: -1 }).success).toBe(false);
    expect(toolsConfigSchema.safeParse({ outputMaxBytes: 1.5 }).success).toBe(false);
  });
});

describe('skillsConfigSchema (ADR-126)', () => {
  it('дефолты: пустые списки, inlineShell=false', () => {
    const parsed = skillsConfigSchema.parse({});
    expect(parsed.paths).toEqual([]);
    expect(parsed.urls).toEqual([]);
    expect(parsed.trustedProjectDirs).toEqual([]);
    expect(parsed.inlineShell).toBe(false);
  });

  it('принимает paths/urls/trustedProjectDirs/inlineShell', () => {
    const parsed = skillsConfigSchema.parse({
      paths: ['~/my-skills'],
      urls: ['https://example.com/skills'],
      trustedProjectDirs: ['/work/proj'],
      inlineShell: true,
    });
    expect(parsed.paths).toEqual(['~/my-skills']);
    expect(parsed.urls).toEqual(['https://example.com/skills']);
    expect(parsed.trustedProjectDirs).toEqual(['/work/proj']);
    expect(parsed.inlineShell).toBe(true);
  });

  it('urls: не-строковые значения отклоняются', () => {
    expect(skillsConfigSchema.safeParse({ urls: [42] }).success).toBe(false);
  });
});

describe('instructionsConfigSchema (ADR-069)', () => {
  it('дефолты: enabled/claudeCompat, кап 10 000, пустые sources/excludeProjects', () => {
    const parsed = instructionsConfigSchema.parse({});
    expect(parsed.enabled).toBe(true);
    expect(parsed.claudeCompat).toBe(true);
    expect(parsed.contextCompat).toBe(false);
    expect(parsed.headRatio).toBe(0.7);
    expect(parsed.tailRatio).toBe(0.2);
    // Кап задан по умолчанию (10 000); legacy-динамика от окна — только без него.
    expect(parsed.maxChars).toBe(10_000);
    expect(parsed.totalMaxChars).toBe(524_288);
    expect(parsed.windowRatio).toBe(0.06);
    expect(parsed.minChars).toBe(20_000);
    expect(parsed.maxCharsCeiling).toBe(500_000);
    expect(parsed.sources).toEqual([]);
    expect(parsed.excludeProjects).toEqual([]);
    expect(parsed.allowInstallTreeFallback).toBe(false);
  });

  it('дефолты lazy и fetch (ADR-069 §4/§5.1)', () => {
    const parsed = instructionsConfigSchema.parse({});
    expect(parsed.lazy).toEqual({
      enabled: true,
      maxAncestors: 5,
      maxChars: 3_000,
      excludeDirs: ['node_modules', '.git', 'vendor', 'dist', 'build', '.next', 'coverage', 'tmp', '.cache'],
    });
    expect(parsed.fetch).toEqual({ timeoutMs: 5_000, cacheTtlSec: 3_600, maxBytes: 262_144 });
  });

  it('источник: position по умолчанию after, kind path|url, ttlSec опционален', () => {
    const parsed = instructionSourceConfigSchema.parse({ kind: 'url', value: 'https://x/AGENTS.md' });
    expect(parsed.position).toBe('after');
    expect(parsed.ttlSec).toBeUndefined();
    expect(
      instructionSourceConfigSchema.parse({
        kind: 'path',
        value: './extra.md',
        position: 'before',
        label: 'extra',
        ttlSec: 60,
      }).position,
    ).toBe('before');
  });

  it('источник: неизвестный kind/position отклоняются', () => {
    expect(instructionSourceConfigSchema.safeParse({ kind: 'ftp', value: 'x' }).success).toBe(false);
    expect(
      instructionSourceConfigSchema.safeParse({ kind: 'path', value: 'x', position: 'middle' }).success,
    ).toBe(false);
  });

  it('принимает maxChars-override и excludeProjects', () => {
    const parsed = instructionsConfigSchema.parse({
      maxChars: 40_000,
      excludeProjects: ['remote:p1'],
      sources: [{ kind: 'url', value: 'https://example.com/AGENTS.md' }],
    });
    expect(parsed.maxChars).toBe(40_000);
    expect(parsed.excludeProjects).toEqual(['remote:p1']);
    expect(parsed.sources).toHaveLength(1);
  });
});

describe('executionConfigSchema (ADR-077)', () => {
  it('дефолты: mode=inline, remote без адресов, 30 с, fail-closed', () => {
    const parsed = executionConfigSchema.parse({});
    expect(parsed.mode).toBe('inline');
    expect(parsed.remote.url).toEqual([]);
    expect(parsed.remote.timeoutMs).toBe(30_000);
    expect(parsed.remote.failMode).toBe('fail');
    expect(parsed.remote.tokenSecret).toBe('');
    expect(parsed.remote.concurrency).toBeUndefined();
  });

  it('принимает список адресов исполнителей и параметры remote', () => {
    const parsed = executionConfigSchema.parse({
      mode: 'remote',
      remote: {
        url: ['http://synth-executor:8080'],
        timeoutMs: 60_000,
        concurrency: 4,
        failMode: 'inline-fallback',
        tokenSecret: '/var/synth/secrets/executor-token',
      },
    });
    expect(parsed.mode).toBe('remote');
    expect(parsed.remote.url).toEqual(['http://synth-executor:8080']);
    expect(parsed.remote.timeoutMs).toBe(60_000);
    expect(parsed.remote.concurrency).toBe(4);
    expect(parsed.remote.failMode).toBe('inline-fallback');
    expect(parsed.remote.tokenSecret).toBe('/var/synth/secrets/executor-token');
  });

  it('fail-closed: неизвестный mode отклоняется схемой', () => {
    expect(executionConfigSchema.safeParse({ mode: 'inlne' }).success).toBe(false);
  });

  it('fail-closed: неизвестный failMode отклоняется схемой', () => {
    expect(
      executionConfigSchema.safeParse({ remote: { failMode: 'fallback' } }).success,
    ).toBe(false);
  });

  it('нечисловые/неположительные значения отклоняются', () => {
    expect(
      executionConfigSchema.safeParse({ remote: { timeoutMs: 0 } }).success,
    ).toBe(false);
    expect(
      executionConfigSchema.safeParse({ remote: { concurrency: 0 } }).success,
    ).toBe(false);
  });
});

/**
 * ADR-090 Ф7: форма серверной политики плагинов в гибриде (`plugins.hybrid`).
 */
describe('pluginsHybridConfigSchema (ADR-090 Ф7)', () => {
  it('дефолт: сервер не ограничивает (off), список пуст', () => {
    expect(pluginsHybridConfigSchema.parse({})).toEqual({ mode: 'off', allow: [] });
  });

  it('принимает allowlist со списком имён', () => {
    expect(
      pluginsHybridConfigSchema.parse({ mode: 'allowlist', allow: ['demo'] }),
    ).toEqual({ mode: 'allowlist', allow: ['demo'] });
  });

  it('fail-closed: неизвестный режим и пустое имя отклоняются', () => {
    expect(pluginsHybridConfigSchema.safeParse({ mode: 'weird' }).success).toBe(false);
    expect(pluginsHybridConfigSchema.safeParse({ allow: [''] }).success).toBe(false);
  });

  it('секция plugins: hybrid подставляется дефолтом', () => {
    const parsed = pluginsConfigSchema.parse({});
    expect(parsed.hybrid).toEqual({ mode: 'off', allow: [] });
    expect(pluginsConfigSchema.parse({ hybrid: { mode: 'allowlist', allow: ['a'] } }).hybrid).toEqual({
      mode: 'allowlist',
      allow: ['a'],
    });
  });

  it('plugins.registry/trustedRegistries: дефолты и нормализация URL', () => {
    const defaults = pluginsConfigSchema.parse({});
    expect(defaults.registry).toBe('https://registry.npmjs.org');
    // ADR-161: дефолт доверенных реестров — наш Gitea npm (нормализованный URL).
    expect(defaults.trustedRegistries).toEqual(['https://git.itphx.ru/api/packages/itphx/npm']);
    expect(defaults.trustedRegistries).toEqual(
      defaults.trustedRegistries.map((url) => normalizePluginRegistry(url)),
    );

    const parsed = pluginsConfigSchema.parse({
      registry: ' HTTPS://Git.Example.COM/api/packages/itphx/npm/ ',
      trustedRegistries: [
        'https://Git.Example.COM/api/packages/itphx/npm/',
        'https://registry.npmjs.org/',
      ],
    });
    expect(parsed.registry).toBe('https://git.example.com/api/packages/itphx/npm');
    expect(parsed.trustedRegistries).toEqual([
      'https://git.example.com/api/packages/itphx/npm',
      'https://registry.npmjs.org',
    ]);
  });

  it('plugins.registry/trustedRegistries: невалидный URL отклоняется', () => {
    expect(pluginsConfigSchema.safeParse({ registry: 'not a url' }).success).toBe(false);
    expect(
      pluginsConfigSchema.safeParse({ trustedRegistries: ['ftp://example.com/npm'] }).success,
    ).toBe(false);
  });
});

/**
 * ADR-076: секция `git` — таймауты сетевых git-операций (clone/fetch).
 */
describe('gitConfigSchema (ADR-076)', () => {
  it('дефолт: таймауты clone/fetch — 5 минут, локальные — 2 минуты, сетевые — 5 минут', () => {
    expect(gitConfigSchema.parse({})).toEqual({
      cloneTimeoutMs: 300_000,
      fetchTimeoutMs: 300_000,
      localTimeoutMs: 120_000,
      networkTimeoutMs: 300_000,
    });
  });

  it('0 — без таймаута (валидное значение)', () => {
    expect(gitConfigSchema.parse({ cloneTimeoutMs: 0, fetchTimeoutMs: 0 })).toEqual({
      cloneTimeoutMs: 0,
      fetchTimeoutMs: 0,
      localTimeoutMs: 120_000,
      networkTimeoutMs: 300_000,
    });
    expect(gitConfigSchema.parse({ localTimeoutMs: 0, networkTimeoutMs: 0 })).toEqual({
      cloneTimeoutMs: 300_000,
      fetchTimeoutMs: 300_000,
      localTimeoutMs: 0,
      networkTimeoutMs: 0,
    });
  });

  it('отрицательный таймаут отклоняется', () => {
    expect(gitConfigSchema.safeParse({ fetchTimeoutMs: -1 }).success).toBe(false);
    expect(gitConfigSchema.safeParse({ localTimeoutMs: -1 }).success).toBe(false);
    expect(gitConfigSchema.safeParse({ networkTimeoutMs: -1 }).success).toBe(false);
  });
});

/**
 * Этап 1 roadmap 0.13 (блок 3): секция `questions` — «вопрос пользователю».
 */
describe('questionsConfigSchema (этап 1 roadmap 0.13 — блок 3)', () => {
  it('дефолт: без таймаута ответа, retention 14 дней', () => {
    expect(questionsConfigSchema.parse({})).toEqual({ timeoutMs: 0, retentionDays: 14 });
  });

  it('timeoutMs = 0 — без таймаута (валидное значение)', () => {
    expect(questionsConfigSchema.parse({ timeoutMs: 0 }).timeoutMs).toBe(0);
  });

  it('отрицательный таймаут отклоняется', () => {
    expect(questionsConfigSchema.safeParse({ timeoutMs: -1 }).success).toBe(false);
  });
});

/**
 * PROP-097: секция `background` — реестр фоновых прогонов (саб-агенты и
 * шелл-процессы).
 */
describe('backgroundConfigSchema (PROP-096/PROP-097)', () => {
  it('дефолт: 2 саб-агента, 5 процессов, 10 идущих прогонов, лог 10 МиБ', () => {
    expect(backgroundConfigSchema.parse({})).toEqual({
      enabled: true,
      maxSubagentsPerSession: 2,
      maxProcessesPerSession: 5,
      maxRunsPerSession: 10,
      logMaxBytes: 10_485_760,
      retentionDays: 7,
    });
  });

  it('нулевые лимиты допустимы (без ограничения)', () => {
    const parsed = backgroundConfigSchema.parse({ maxProcessesPerSession: 0, logMaxBytes: 0 });
    expect(parsed.maxProcessesPerSession).toBe(0);
    expect(parsed.logMaxBytes).toBe(0);
  });

  it('отрицательные лимиты отклоняются', () => {
    expect(backgroundConfigSchema.safeParse({ maxProcessesPerSession: -1 }).success).toBe(false);
    expect(backgroundConfigSchema.safeParse({ logMaxBytes: -1 }).success).toBe(false);
  });
});

/**
 * ADR-149: секция `recovery` — бюджет автовосстановления прерванных ходов.
 */
describe('recoveryConfigSchema (ADR-149)', () => {
  it('дефолт: автовосстановление включено, 3 попытки на ход, crash-loop 3/10 мин', () => {
    expect(recoveryConfigSchema.parse({})).toEqual({
      autoResume: true,
      maxAttempts: 3,
      crashLoop: {
        windowMinutes: 10,
        maxRestarts: 3,
      },
    });
  });

  it('подсекция crashLoop заполняется дефолтами, когда не задана', () => {
    expect(recoveryConfigSchema.parse({ autoResume: false }).crashLoop).toEqual({
      windowMinutes: 10,
      maxRestarts: 3,
    });
  });

  it('autoResume=false допустим (мастер-выключатель)', () => {
    expect(recoveryConfigSchema.parse({ autoResume: false }).autoResume).toBe(false);
  });

  it('нулевые и отрицательные бюджеты отклоняются', () => {
    expect(recoveryConfigSchema.safeParse({ maxAttempts: 0 }).success).toBe(false);
    expect(recoveryConfigSchema.safeParse({ maxAttempts: -1 }).success).toBe(false);
    expect(
      recoveryConfigSchema.safeParse({ crashLoop: { windowMinutes: 0 } }).success,
    ).toBe(false);
    expect(
      recoveryConfigSchema.safeParse({ crashLoop: { maxRestarts: 0 } }).success,
    ).toBe(false);
  });

  it('дробные значения отклоняются', () => {
    expect(recoveryConfigSchema.safeParse({ maxAttempts: 1.5 }).success).toBe(false);
    expect(
      recoveryConfigSchema.safeParse({ crashLoop: { windowMinutes: 2.5 } }).success,
    ).toBe(false);
  });
});

/**
 * Секция `agents` — предохранитель по объёму промпта саб-агента и лимит
 * глубины вложенности.
 */
describe('agentsConfigSchema', () => {
  it('дефолт: 0 (без лимита), глубина вложенности 1', () => {
    expect(agentsConfigSchema.parse({})).toEqual({
      subagentMaxInputTokens: 0,
      subagentDepth: 1,
    });
  });

  it('0 — ограничение выключено (валидное значение)', () => {
    expect(agentsConfigSchema.parse({ subagentMaxInputTokens: 0 }).subagentMaxInputTokens).toBe(0);
    expect(agentsConfigSchema.parse({ subagentDepth: 0 }).subagentDepth).toBe(0);
  });

  it('дробное/отрицательное значение отклоняется', () => {
    expect(agentsConfigSchema.safeParse({ subagentMaxInputTokens: -1 }).success).toBe(false);
    expect(agentsConfigSchema.safeParse({ subagentMaxInputTokens: 1.5 }).success).toBe(false);
    expect(agentsConfigSchema.safeParse({ subagentDepth: -1 }).success).toBe(false);
    expect(agentsConfigSchema.safeParse({ subagentDepth: 1.5 }).success).toBe(false);
  });

  it('лимит глубины: целые значения принимаются (2 — вложенность на два уровня)', () => {
    expect(agentsConfigSchema.parse({ subagentDepth: 2 }).subagentDepth).toBe(2);
    expect(agentsConfigSchema.parse({ subagentDepth: 5 }).subagentDepth).toBe(5);
  });
});

/**
 * Секция `limits` — лимит тяжёлых операций с сессиями в минуту.
 */
describe('limitsConfigSchema', () => {
  it('дефолт: 10 операций в минуту', () => {
    expect(limitsConfigSchema.parse({})).toEqual({ sessionOpsPerMinute: 10 });
  });

  it('0 — ограничение выключено (валидное значение)', () => {
    expect(limitsConfigSchema.parse({ sessionOpsPerMinute: 0 }).sessionOpsPerMinute).toBe(0);
  });

  it('целые значения принимаются', () => {
    expect(limitsConfigSchema.parse({ sessionOpsPerMinute: 1 }).sessionOpsPerMinute).toBe(1);
    expect(limitsConfigSchema.parse({ sessionOpsPerMinute: 500 }).sessionOpsPerMinute).toBe(500);
  });

  it('дробное/отрицательное значение отклоняется', () => {
    expect(limitsConfigSchema.safeParse({ sessionOpsPerMinute: -1 }).success).toBe(false);
    expect(limitsConfigSchema.safeParse({ sessionOpsPerMinute: 1.5 }).success).toBe(false);
  });
});

/**
 * ADR-115: секция `attachments` — лимиты и политика вложений сообщений.
 */
describe('attachmentsConfigSchema (ADR-115)', () => {
  it('дефолт: включены, все семейства, 100 МиБ на файл, 10 файлов, 1 ГиБ на сессию, GC 30 дней', () => {
    expect(attachmentsConfigSchema.parse({})).toEqual({
      enabled: true,
      modalities: { image: true, pdf: true, audio: true, video: true },
      maxBytesPerFile: 104_857_600,
      maxFilesPerMessage: 10,
      maxBytesPerSession: 1_073_741_824,
      allowedMimePrefixes: ['image/', 'audio/', 'video/', 'application/pdf', 'text/'],
      workspaceFallback: true,
      gcDays: 30,
      // ADR-115: сжатие только на границе отправки (оригинал в blob).
      compression: {
        enabled: true,
        image: { enabled: true, maxSidePx: 2048, quality: 85, minBytes: 1_048_576 },
        video: {
          enabled: true,
          maxHeightPx: 720,
          bitrateKbps: 2000,
          audioBitrateKbps: 96,
          minBytes: 8_388_608,
        },
        audio: {
          enabled: true,
          bitrateKbps: 64,
          channels: 1,
          sampleRateHz: 16_000,
          minBytes: 4_194_304,
        },
      },
      // ADR-115: серверные миниатюры (производный JPEG в blob).
      thumbnail: { enabled: true, maxWidthPx: 512 },
      // ADR-115: размер части chunked-загрузки — 8 МиБ.
      maxChunkBytes: 8_388_608,
      // ADR-115: пределы числа незавершённых chunked-загрузок.
      maxActiveUploadsPerSession: 16,
      maxActiveUploads: 256,
      // Квота staging-загрузок на владельца (находка аудита раунда 4 §7).
      maxStagingBytesPerOwner: 1_073_741_824,
      maxStagingObjectsPerOwner: 500,
    });
  });

  it('квота staging: 0 — без ограничения, отрицательное/дробное отклоняется', () => {
    expect(attachmentsConfigSchema.parse({ maxStagingBytesPerOwner: 0 })).toMatchObject({
      maxStagingBytesPerOwner: 0,
      maxStagingObjectsPerOwner: 500,
    });
    expect(attachmentsConfigSchema.parse({ maxStagingObjectsPerOwner: 0 })).toMatchObject({
      maxStagingObjectsPerOwner: 0,
    });
    expect(attachmentsConfigSchema.safeParse({ maxStagingBytesPerOwner: -1 }).success).toBe(false);
    expect(attachmentsConfigSchema.safeParse({ maxStagingObjectsPerOwner: 1.5 }).success).toBe(false);
    expect(attachmentsConfigSchema.safeParse({ maxStagingObjectsPerOwner: -1 }).success).toBe(false);
  });

  it('частичный compression дополняется дефолтами по семействам (prefault)', () => {
    const parsed = attachmentsConfigSchema.parse({
      compression: { image: { maxSidePx: 1600 }, video: { enabled: false } },
    });
    expect(parsed.compression.enabled).toBe(true);
    expect(parsed.compression.image).toEqual({
      enabled: true,
      maxSidePx: 1600,
      quality: 85,
      minBytes: 1_048_576,
    });
    expect(parsed.compression.video).toMatchObject({ enabled: false, maxHeightPx: 720 });
    expect(parsed.compression.audio.bitrateKbps).toBe(64);
  });

  it('compression/thumbnail/maxChunkBytes: значения вне диапазонов схемы → ошибка', () => {
    expect(attachmentsConfigSchema.safeParse({ compression: { image: { maxSidePx: 16 } } }).success).toBe(false);
    expect(attachmentsConfigSchema.safeParse({ compression: { image: { quality: 0 } } }).success).toBe(false);
    expect(attachmentsConfigSchema.safeParse({ compression: { video: { bitrateKbps: 10 } } }).success).toBe(false);
    expect(attachmentsConfigSchema.safeParse({ compression: { audio: { channels: 3 } } }).success).toBe(false);
    expect(attachmentsConfigSchema.safeParse({ thumbnail: { maxWidthPx: 2048 } }).success).toBe(false);
    expect(attachmentsConfigSchema.safeParse({ maxChunkBytes: 512 }).success).toBe(false);
    // Границы допустимы.
    expect(attachmentsConfigSchema.safeParse({ maxChunkBytes: 1024 }).success).toBe(true);
  });

  it('частичный modalities дополняется дефолтами (prefault)', () => {
    expect(attachmentsConfigSchema.parse({ modalities: { video: false } }).modalities).toEqual({
      image: true,
      pdf: true,
      audio: true,
      video: false,
    });
  });

  it('нулевой срок GC допустим (без ограничения), отрицательные лимиты — нет', () => {
    expect(attachmentsConfigSchema.parse({ gcDays: 0 }).gcDays).toBe(0);
    expect(attachmentsConfigSchema.safeParse({ maxBytesPerFile: 0 }).success).toBe(false);
    expect(attachmentsConfigSchema.safeParse({ maxFilesPerMessage: -1 }).success).toBe(false);
  });

  it('modalityModels: необязательное поле — без него настройка не задана', () => {
    const parsed = attachmentsConfigSchema.parse({});
    expect(parsed.modalityModels).toBeUndefined();
    // Отсутствие записи ≠ ошибка: обработка не настроена (вложение отбрасывается).
    expect(attachmentsConfigSchema.safeParse({ modalityModels: {} }).success).toBe(true);
  });

  it('modalityModels: валидные ссылки по семействам принимаются частично', () => {
    const parsed = attachmentsConfigSchema.parse({
      modalityModels: {
        image: { provider: 'openai', model: 'gpt-4o' },
        audio: { provider: 'local', model: 'whisper' },
      },
    });
    expect(parsed.modalityModels).toEqual({
      image: { provider: 'openai', model: 'gpt-4o' },
      audio: { provider: 'local', model: 'whisper' },
    });
    expect(parsed.modalityModels?.pdf).toBeUndefined();
    expect(parsed.modalityModels?.video).toBeUndefined();
  });

  it('modalityModels: невалидная ссылка (пустые provider/model, лишний ключ) → ошибка', () => {
    expect(
      attachmentsConfigSchema.safeParse({ modalityModels: { image: { provider: '', model: 'gpt-4o' } } }).success,
    ).toBe(false);
    expect(
      attachmentsConfigSchema.safeParse({ modalityModels: { image: { provider: 'openai' } } }).success,
    ).toBe(false);
    // Лишние ключи в ссылке отбрасываются (как у остальных схем каталога).
    expect(
      attachmentsConfigSchema.parse({ modalityModels: { image: { provider: 'openai', model: 'x', extra: 1 } } })
        .modalityModels?.image,
    ).toEqual({ provider: 'openai', model: 'x' });
    // Неизвестное семейство (например, модель-модальность `text`) схемой не
    // принимается как ключ: поле отбрасывается (HTTP-роут отвечает 400).
    expect(
      attachmentsConfigSchema.parse({ modalityModels: { text: { provider: 'openai', model: 'gpt-4o' } } })
        .modalityModels,
    ).toEqual({});
  });
});

describe('commandPolicyConfigSchema (PROP-136b)', () => {
  it('дефолты: выключено, http, failMode open, таймаут 2 с, путь OPA', () => {
    const parsed = commandPolicyConfigSchema.parse({});
    expect(parsed).toEqual({
      enabled: false,
      provider: 'http',
      url: '',
      tokenSecret: '',
      failMode: 'open',
      timeoutMs: 2_000,
      opaPath: '/v1/data/synth/exec/decision',
    });
  });

  it('enabled: true без url → ошибка (fail-closed старта)', () => {
    const result = commandPolicyConfigSchema.safeParse({ enabled: true });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.join('.') === 'url')).toBe(true);
    }
    expect(commandPolicyConfigSchema.safeParse({ enabled: true, url: '   ' }).success).toBe(false);
    // С адресом — валидно.
    expect(
      commandPolicyConfigSchema.safeParse({ enabled: true, url: 'http://policy.local' }).success,
    ).toBe(true);
  });

  it('provider/failMode — только закрытые наборы', () => {
    expect(commandPolicyConfigSchema.safeParse({ provider: 'off' }).success).toBe(false);
    expect(commandPolicyConfigSchema.safeParse({ failMode: 'deny' }).success).toBe(false);
    expect(commandPolicyConfigSchema.parse({ provider: 'opa', failMode: 'closed' })).toMatchObject({
      provider: 'opa',
      failMode: 'closed',
    });
  });

  it('timeoutMs — целое ≥ 1', () => {
    expect(commandPolicyConfigSchema.safeParse({ timeoutMs: 0 }).success).toBe(false);
    expect(commandPolicyConfigSchema.safeParse({ timeoutMs: 1.5 }).success).toBe(false);
    expect(commandPolicyConfigSchema.parse({ timeoutMs: 5_000 }).timeoutMs).toBe(5_000);
  });

  it('securityConfigSchema подставляет секцию целиком (prefault)', () => {
    const parsed = securityConfigSchema.parse({});
    expect(parsed.commandPolicy.enabled).toBe(false);
    expect(parsed.commandPolicy.failMode).toBe('open');
  });
});

/**
 * ADR-140: секция `auth.oidc.groups` — источник групп пользователя
 * (claim IdP + allowlist имён). Секция опциональна: старые конфиги без неё
 * валидны; пустой allowlist — групп нет (fail-closed).
 */
describe('authConfigSchema — auth.sessionMaxAgeMinutes (TTL cookie-сессии)', () => {
  it('дефолт 1440 мин (24 ч)', () => {
    expect(authConfigSchema.parse({}).sessionMaxAgeMinutes).toBe(1440);
  });

  it('границы 1 … 525600 (365 суток)', () => {
    expect(authConfigSchema.parse({ sessionMaxAgeMinutes: 1 }).sessionMaxAgeMinutes).toBe(1);
    expect(authConfigSchema.parse({ sessionMaxAgeMinutes: 525600 }).sessionMaxAgeMinutes).toBe(525600);
    expect(authConfigSchema.safeParse({ sessionMaxAgeMinutes: 0 }).success).toBe(false);
    expect(authConfigSchema.safeParse({ sessionMaxAgeMinutes: -1 }).success).toBe(false);
    expect(authConfigSchema.safeParse({ sessionMaxAgeMinutes: 525601 }).success).toBe(false);
    expect(authConfigSchema.safeParse({ sessionMaxAgeMinutes: 1.5 }).success).toBe(false);
  });
});

describe('authConfigSchema — auth.oidc.groups (ADR-140)', () => {
  it('без oidc секции групп нет', () => {
    const parsed = authConfigSchema.parse({});
    expect(parsed.oidc).toBeUndefined();
  });

  it('oidc без groups → секции нет (старый конфиг валиден)', () => {
    const parsed = authConfigSchema.parse({ oidc: { enabled: true } });
    expect(parsed.oidc?.enabled).toBe(true);
    expect(parsed.oidc?.groups).toBeUndefined();
  });

  it('groups: дефолты claim=groups, allow=[]', () => {
    const parsed = authConfigSchema.parse({ oidc: { enabled: true, groups: {} } });
    expect(parsed.oidc?.groups).toEqual({ claim: 'groups', allow: [] });
  });

  it('groups: явные claim/allow сохраняются', () => {
    const parsed = authConfigSchema.parse({
      oidc: { enabled: true, groups: { claim: 'roles_groups', allow: ['team-a', 'team-b'] } },
    });
    expect(parsed.oidc?.groups).toEqual({ claim: 'roles_groups', allow: ['team-a', 'team-b'] });
  });

  it('пустой claim и пустое имя группы — ошибка', () => {
    expect(authConfigSchema.safeParse({ oidc: { groups: { claim: '' } } }).success).toBe(false);
    expect(authConfigSchema.safeParse({ oidc: { groups: { allow: [''] } } }).success).toBe(false);
  });
});

/**
 * ADR-147: `llmGateway.enabled` — единый дефолт `true` для всех профилей.
 * Два источника дефолта (Zod-схема и `defaultConfig`) обязаны совпадать.
 */
describe('llmGateway.enabled — единый дефолт (ADR-147)', () => {
  it('Zod-схема подставляет true при парсинге частичного объекта', () => {
    expect(synthConfigSchema.parse({}).llmGateway.enabled).toBe(true);
  });

  it('defaultConfig.llmGateway.enabled === true (согласовано со схемой)', () => {
    expect(defaultConfig.llmGateway.enabled).toBe(true);
  });
});
