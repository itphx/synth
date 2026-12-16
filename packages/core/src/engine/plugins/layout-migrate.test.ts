/**
 * ADR-090/ADR-079: миграция legacy-раскладки плагинов `{dataDir}/plugin` →
 * `<home>/plugin` при старте с home.
 *
 * До фикса `--home` сервер игнорировал home и держал плагины в `{dataDir}/plugin`;
 * после включения home-раскладки уже установленные плагины «терялись». Проверяется:
 * 1) перенос при отсутствующей цели (включая `installed/…`, `plugins.json`,
 *    `plugins.lock.json`, `plugin-approvals.json`);
 * 2) перенос при существующей пустой цели (пустые `installed/`/`quarantine/`);
 * 3) конфликт: обе раскладки с данными — ничего не трогается, вызывается `warn`;
 * 4) без home — no-op;
 * 5) идемпотентность: повторный вызов после миграции — тихий no-op.
 * 6) гонка/укрепление: цель-файл и непустая цель не удаляются; неразрушающее
 *    удаление «пустой» цели (`removeEmptyTarget`: только `rmdir`, без рекурсивного
 *    `rm`, при изменении цели — `changed` без удаления); после переноса не
 *    остаётся временных каталогов `*.migrating-*`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { preparePluginLayout, removeEmptyTarget } from './layout.js';

describe('preparePluginLayout: миграция legacy `{dataDir}/plugin` → `<home>/plugin`', () => {
  let baseDir: string;
  let dataDir: string;
  let home: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'synth-plugin-migrate-'));
    dataDir = join(baseDir, 'data');
    home = join(baseDir, 'home');
    await mkdir(dataDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  /** Заполнить legacy-раскладку `{dataDir}/plugin` реальным составом. */
  async function seedLegacyLayout(): Promise<string> {
    const legacyRoot = join(dataDir, 'plugin');
    const bundleDir = join(legacyRoot, 'installed', 'synth-memory@0.2.1');
    await mkdir(bundleDir, { recursive: true });
    await writeFile(
      join(bundleDir, 'synth.pack'),
      '{"name":"synth-memory","version":"0.2.1","kind":"plugin"}',
      'utf-8',
    );
    await writeFile(
      join(legacyRoot, 'plugins.json'),
      JSON.stringify({ plugins: { 'synth-memory': { enabled: true } } }),
      'utf-8',
    );
    await writeFile(
      join(legacyRoot, 'plugins.lock.json'),
      JSON.stringify({ version: 1, plugins: {} }),
      'utf-8',
    );
    await writeFile(
      join(legacyRoot, 'plugin-approvals.json'),
      JSON.stringify({ approvals: {} }),
      'utf-8',
    );
    return legacyRoot;
  }

  it('цели нет → legacy перенесён целиком в `<home>/plugin`, `{dataDir}/plugin` удалён', async () => {
    const legacyRoot = await seedLegacyLayout();
    const logs: string[] = [];
    const warns: string[] = [];

    const layout = await preparePluginLayout({
      dataDir,
      home,
      env: {},
      log: (message) => logs.push(message),
      warn: (message) => warns.push(message),
    });

    expect(layout.root).toBe(join(home, 'plugin'));
    expect(layout.lockPath).toBe(join(home, 'plugin', 'plugins.lock.json'));
    expect(existsSync(legacyRoot)).toBe(false);
    expect(
      existsSync(join(home, 'plugin', 'installed', 'synth-memory@0.2.1', 'synth.pack')),
    ).toBe(true);
    expect(existsSync(join(home, 'plugin', 'plugins.json'))).toBe(true);
    expect(existsSync(join(home, 'plugin', 'plugins.lock.json'))).toBe(true);
    expect(existsSync(join(home, 'plugin', 'plugin-approvals.json'))).toBe(true);
    expect(
      await readFile(join(home, 'plugin', 'installed', 'synth-memory@0.2.1', 'synth.pack'), 'utf-8'),
    ).toContain('synth-memory');
    expect(warns).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(`перенесена из ${legacyRoot} в ${layout.root}`);
  });

  it('цель существует и пуста (пустые `installed/` и `quarantine/`) → legacy перенесён', async () => {
    const legacyRoot = await seedLegacyLayout();
    const targetRoot = join(home, 'plugin');
    await mkdir(join(targetRoot, 'installed'), { recursive: true });
    await mkdir(join(targetRoot, 'quarantine'), { recursive: true });
    const logs: string[] = [];
    const warns: string[] = [];

    const layout = await preparePluginLayout({
      dataDir,
      home,
      env: {},
      log: (message) => logs.push(message),
      warn: (message) => warns.push(message),
    });

    expect(layout.root).toBe(targetRoot);
    expect(existsSync(legacyRoot)).toBe(false);
    expect(
      existsSync(join(targetRoot, 'installed', 'synth-memory@0.2.1', 'synth.pack')),
    ).toBe(true);
    expect(existsSync(join(targetRoot, 'plugins.lock.json'))).toBe(true);
    expect(warns).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  it('цель существует с данными → обе раскладки не тронуты, вызывается warn', async () => {
    const legacyRoot = await seedLegacyLayout();
    const targetRoot = join(home, 'plugin');
    await mkdir(join(targetRoot, 'installed'), { recursive: true });
    await writeFile(join(targetRoot, 'plugins.json'), '{"plugins":{}}', 'utf-8');
    const logs: string[] = [];
    const warns: string[] = [];

    const layout = await preparePluginLayout({
      dataDir,
      home,
      env: {},
      log: (message) => logs.push(message),
      warn: (message) => warns.push(message),
    });

    expect(layout.root).toBe(targetRoot);
    expect(existsSync(legacyRoot)).toBe(true);
    expect(existsSync(join(legacyRoot, 'plugins.lock.json'))).toBe(true);
    expect(existsSync(join(targetRoot, 'plugins.json'))).toBe(true);
    expect(existsSync(join(targetRoot, 'installed', 'synth-memory@0.2.1'))).toBe(false);
    expect(logs).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(legacyRoot);
    expect(warns[0]).toContain(targetRoot);
    expect(warns[0]).toContain('не перенесена');
  });

  it('цель существует и пуста, но с недопустимым подкаталогом → ничего не удаляется, warn', async () => {
    const legacyRoot = await seedLegacyLayout();
    const targetRoot = join(home, 'plugin');
    await mkdir(join(targetRoot, 'other'), { recursive: true });
    const logs: string[] = [];
    const warns: string[] = [];

    const layout = await preparePluginLayout({
      dataDir,
      home,
      env: {},
      log: (message) => logs.push(message),
      warn: (message) => warns.push(message),
    });

    expect(layout.root).toBe(targetRoot);
    expect(existsSync(legacyRoot)).toBe(true);
    expect(existsSync(join(legacyRoot, 'plugins.lock.json'))).toBe(true);
    expect(existsSync(join(targetRoot, 'other'))).toBe(true);
    expect(logs).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('не перенесена');
  });

  it('цель — файл, а не каталог → ничего не удаляется, warn', async () => {
    const legacyRoot = await seedLegacyLayout();
    const targetRoot = join(home, 'plugin');
    await mkdir(home, { recursive: true });
    await writeFile(targetRoot, 'not-a-directory', 'utf-8');
    const logs: string[] = [];
    const warns: string[] = [];

    const layout = await preparePluginLayout({
      dataDir,
      home,
      env: {},
      log: (message) => logs.push(message),
      warn: (message) => warns.push(message),
    });

    expect(layout.root).toBe(targetRoot);
    expect(existsSync(legacyRoot)).toBe(true);
    expect(existsSync(join(legacyRoot, 'plugins.lock.json'))).toBe(true);
    expect(await readFile(targetRoot, 'utf-8')).toBe('not-a-directory');
    expect(logs).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('не является каталогом');
  });

  it('после переноса в цель не остаётся временных каталогов `*.migrating-*`, legacy удалён', async () => {
    const legacyRoot = await seedLegacyLayout();

    await preparePluginLayout({ dataDir, home, env: {}, log: () => {}, warn: () => {} });

    const homeEntries = await readdir(home);
    expect(homeEntries).toEqual(['plugin']);
    expect(homeEntries.filter((name) => name.includes('.migrating-'))).toEqual([]);
    expect(existsSync(legacyRoot)).toBe(false);
    expect(existsSync(join(home, 'plugin', 'plugins.lock.json'))).toBe(true);
  });

  it('home не задан → no-op: legacy не тронут, `<home>/plugin` не создаётся', async () => {
    const legacyRoot = await seedLegacyLayout();
    const logs: string[] = [];
    const warns: string[] = [];

    const layout = await preparePluginLayout({
      dataDir,
      env: {},
      log: (message) => logs.push(message),
      warn: (message) => warns.push(message),
    });

    expect(layout.root).toBe(legacyRoot);
    expect(existsSync(join(legacyRoot, 'installed', 'synth-memory@0.2.1', 'synth.pack'))).toBe(true);
    expect(existsSync(join(legacyRoot, 'plugins.lock.json'))).toBe(true);
    expect(existsSync(join(home, 'plugin'))).toBe(false);
    expect(logs).toEqual([]);
    expect(warns).toEqual([]);
  });

  it('идемпотентность: повторный вызов после миграции — тихий no-op', async () => {
    await seedLegacyLayout();
    const first = await preparePluginLayout({ dataDir, home, env: {}, log: () => {}, warn: () => {} });

    const logs: string[] = [];
    const warns: string[] = [];
    const second = await preparePluginLayout({
      dataDir,
      home,
      env: {},
      log: (message) => logs.push(message),
      warn: (message) => warns.push(message),
    });

    expect(second).toEqual(first);
    expect(existsSync(join(home, 'plugin', 'plugins.lock.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'plugin'))).toBe(false);
    expect(logs).toEqual([]);
    expect(warns).toEqual([]);
  });
});

describe('removeEmptyTarget: неразрушающее удаление «пустой» цели', () => {
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'synth-plugin-empty-target-'));
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it('пустая цель с пустыми `installed/` и `quarantine/` → `removed`', async () => {
    const root = join(baseDir, 'plugin');
    await mkdir(join(root, 'installed'), { recursive: true });
    await mkdir(join(root, 'quarantine'), { recursive: true });

    await expect(removeEmptyTarget(root)).resolves.toBe('removed');
    expect(existsSync(root)).toBe(false);
  });

  it('цель с данными (гонка: успели наполнить) → `changed`, ничего не удаляется', async () => {
    const root = join(baseDir, 'plugin');
    await mkdir(join(root, 'installed'), { recursive: true });
    await writeFile(join(root, 'installed', 'late.json'), '{"late":true}', 'utf-8');

    await expect(removeEmptyTarget(root)).resolves.toBe('changed');
    expect(await readFile(join(root, 'installed', 'late.json'), 'utf-8')).toBe('{"late":true}');
  });

  it('цель с пустым `installed/`, но непустым `quarantine/` → `changed`, ничего не удаляется', async () => {
    const root = join(baseDir, 'plugin');
    await mkdir(join(root, 'installed'), { recursive: true });
    await mkdir(join(root, 'quarantine'), { recursive: true });
    await writeFile(join(root, 'quarantine', 'pending.tar'), 'data', 'utf-8');

    await expect(removeEmptyTarget(root)).resolves.toBe('changed');
    expect(existsSync(join(root, 'installed'))).toBe(true);
    expect(existsSync(join(root, 'quarantine', 'pending.tar'))).toBe(true);
  });

  it('цель отсутствует (гонка: успели убрать или ещё нет) → `changed`', async () => {
    const root = join(baseDir, 'missing-plugin');

    await expect(removeEmptyTarget(root)).resolves.toBe('changed');
  });
});
