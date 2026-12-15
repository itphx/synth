/**
 * ADR-160 (Ф5, S6): writer настроек плагина (`writePluginSettings`,
 * `plugins.json`) — атомарная read-modify-write запись.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PLUGIN_SETTINGS_FILE_VERSION } from '@itphx/synth-shared';

import {
  createPluginSettingsReader,
  readPluginEnabled,
  writePluginEnabled,
  writePluginSettings,
} from './settings.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Временный каталог под файл `plugins.json`. */
async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'synth-plugin-settings-writer-'));
  tempDirs.push(dir);
  return dir;
}

describe('writePluginSettings — запись настроек плагина (ADR-160 Ф5)', () => {
  it('создаёт файл, если его не было (version 1, запись плагина)', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');

    const written = await writePluginSettings({
      path,
      plugin: 'demo-plugin',
      settings: { limit: 5 },
    });

    expect(written).toEqual({ limit: 5 });
    const file = JSON.parse(await readFile(path, 'utf-8')) as {
      version: number;
      plugins: Record<string, unknown>;
    };
    expect(file.version).toBe(PLUGIN_SETTINGS_FILE_VERSION);
    expect(file.plugins['demo-plugin']).toEqual({ settings: { limit: 5 } });
  });

  it('создаёт промежуточный каталог при отсутствии', async () => {
    const dir = await makeDir();
    const path = join(dir, 'nested', 'plugin', 'plugins.json');

    await writePluginSettings({ path, plugin: 'demo-plugin', settings: { a: 1 } });

    const file = JSON.parse(await readFile(path, 'utf-8')) as {
      plugins: Record<string, { settings: Record<string, unknown> }>;
    };
    expect(file.plugins['demo-plugin']?.settings).toEqual({ a: 1 });
  });

  it('сливает с чужими записями и сохраняет enabled этого плагина', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        plugins: {
          'demo-plugin': { enabled: false, settings: { old: true } },
          'other-plugin': { enabled: true, settings: { limit: 10 } },
        },
      }),
      'utf-8',
    );

    await writePluginSettings({ path, plugin: 'demo-plugin', settings: { limit: 7 } });

    const file = JSON.parse(await readFile(path, 'utf-8')) as {
      version: number;
      plugins: Record<string, { enabled?: boolean; settings?: Record<string, unknown> }>;
    };
    expect(file.version).toBe(1);
    expect(file.plugins['demo-plugin']).toEqual({ enabled: false, settings: { limit: 7 } });
    expect(file.plugins['other-plugin']).toEqual({ enabled: true, settings: { limit: 10 } });
  });

  it('запись читается через createPluginSettingsReader (без рестарта)', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');
    const reader = createPluginSettingsReader({ path });

    expect(reader('demo-plugin')).toEqual({});

    await writePluginSettings({ path, plugin: 'demo-plugin', settings: { mode: 'x', n: 3 } });

    expect(reader('demo-plugin')).toEqual({ mode: 'x', n: 3 });
    expect(reader('other-plugin')).toEqual({});
  });

  it('повторная запись заменяет settings плагина целиком, а не сливает поля', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');

    await writePluginSettings({ path, plugin: 'demo-plugin', settings: { a: 1, b: 2 } });
    await writePluginSettings({ path, plugin: 'demo-plugin', settings: { b: 3 } });

    const reader = createPluginSettingsReader({ path });
    expect(reader('demo-plugin')).toEqual({ b: 3 });
  });

  it('битый файл не ломает запись: пишется новый валидный', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');
    await writeFile(path, '{ не json', 'utf-8');

    await writePluginSettings({ path, plugin: 'demo-plugin', settings: { a: 1 } });

    const file = JSON.parse(await readFile(path, 'utf-8')) as {
      version: number;
      plugins: Record<string, { settings: Record<string, unknown> }>;
    };
    expect(file.version).toBe(PLUGIN_SETTINGS_FILE_VERSION);
    expect(file.plugins['demo-plugin']?.settings).toEqual({ a: 1 });
  });

  it('после записи не остаётся tmp-файлов', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');

    await writePluginSettings({ path, plugin: 'demo-plugin', settings: { a: 1 } });

    const entries = await readdir(dir);
    expect(entries).toEqual(['plugins.json']);
    expect(entries.some((name) => name.includes('.tmp.'))).toBe(false);
  });

  it('параллельные записи не теряют чужие записи (сериализация по пути)', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');

    await Promise.all([
      writePluginSettings({ path, plugin: 'p1', settings: { v: 1 } }),
      writePluginSettings({ path, plugin: 'p2', settings: { v: 2 } }),
      writePluginSettings({ path, plugin: 'p3', settings: { v: 3 } }),
    ]);

    const reader = createPluginSettingsReader({ path });
    expect(reader('p1')).toEqual({ v: 1 });
    expect(reader('p2')).toEqual({ v: 2 });
    expect(reader('p3')).toEqual({ v: 3 });
  });
});

describe('enabled — персистентность включения плагина (ADR-090)', () => {
  it('readPluginEnabled: файла нет → включён (по умолчанию)', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');
    expect(readPluginEnabled({ path, plugin: 'demo-plugin' })).toBe(true);
  });

  it('readPluginEnabled: явный false → выключен; true/отсутствие поля → включён', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        plugins: {
          disabled: { enabled: false, settings: { a: 1 } },
          enabled: { enabled: true },
          legacy: { settings: { b: 2 } },
        },
      }),
      'utf-8',
    );

    expect(readPluginEnabled({ path, plugin: 'disabled' })).toBe(false);
    expect(readPluginEnabled({ path, plugin: 'enabled' })).toBe(true);
    expect(readPluginEnabled({ path, plugin: 'legacy' })).toBe(true);
    expect(readPluginEnabled({ path, plugin: 'unknown' })).toBe(true);
  });

  it('readPluginEnabled: битый файл → включён (fail-safe, старт не ломается)', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');
    await writeFile(path, '{ не json', 'utf-8');
    expect(readPluginEnabled({ path, plugin: 'demo-plugin' })).toBe(true);
  });

  it('writePluginEnabled: создаёт файл и запись, читается обратно', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');

    expect(await writePluginEnabled({ path, plugin: 'demo-plugin', enabled: false })).toBe(false);

    const file = JSON.parse(await readFile(path, 'utf-8')) as {
      version: number;
      plugins: Record<string, unknown>;
    };
    expect(file.version).toBe(PLUGIN_SETTINGS_FILE_VERSION);
    expect(file.plugins['demo-plugin']).toEqual({ enabled: false });
    expect(readPluginEnabled({ path, plugin: 'demo-plugin' })).toBe(false);

    await writePluginEnabled({ path, plugin: 'demo-plugin', enabled: true });
    expect(readPluginEnabled({ path, plugin: 'demo-plugin' })).toBe(true);
  });

  it('writePluginEnabled: сохраняет settings плагина и записи других плагинов', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        plugins: {
          'demo-plugin': { settings: { limit: 5 } },
          'other-plugin': { enabled: false, settings: { x: 1 } },
        },
      }),
      'utf-8',
    );

    await writePluginEnabled({ path, plugin: 'demo-plugin', enabled: false });

    const file = JSON.parse(await readFile(path, 'utf-8')) as {
      version: number;
      plugins: Record<string, { enabled?: boolean; settings?: Record<string, unknown> }>;
    };
    expect(file.plugins['demo-plugin']).toEqual({ enabled: false, settings: { limit: 5 } });
    expect(file.plugins['other-plugin']).toEqual({ enabled: false, settings: { x: 1 } });
  });

  it('writePluginSettings сохраняет enabled, а writePluginEnabled — settings (взаимно)', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');

    await writePluginEnabled({ path, plugin: 'demo-plugin', enabled: false });
    await writePluginSettings({ path, plugin: 'demo-plugin', settings: { mode: 'fast' } });
    // Настройки записались, флаг выключения не потерян.
    expect(readPluginEnabled({ path, plugin: 'demo-plugin' })).toBe(false);
    expect(createPluginSettingsReader({ path })('demo-plugin')).toEqual({ mode: 'fast' });

    await writePluginEnabled({ path, plugin: 'demo-plugin', enabled: true });
    // Включение не стёрло настройки.
    expect(createPluginSettingsReader({ path })('demo-plugin')).toEqual({ mode: 'fast' });
    expect(readPluginEnabled({ path, plugin: 'demo-plugin' })).toBe(true);
  });

  it('после записи флага не остаётся tmp-файлов', async () => {
    const dir = await makeDir();
    const path = join(dir, 'plugins.json');

    await writePluginEnabled({ path, plugin: 'demo-plugin', enabled: false });

    const entries = await readdir(dir);
    expect(entries).toEqual(['plugins.json']);
  });
});
