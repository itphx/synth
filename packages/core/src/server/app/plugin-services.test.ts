/**
 * ADR-079 × ADR-090: раскладка слоя плагинов сервера уважает `home`.
 *
 * При запуске с `--home H` сервер обязан читать/писать `H/plugin` (та же
 * раскладка, что у CLI `synth plugin …`), а не `{dataDir}/plugin` — иначе
 * `plugins.lock.json`/`plugins.json` и каталоги `installed/` расходятся и
 * установленный плагин не активируется при старте.
 */
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '@itphx/synth-shared';
import { createPluginServices } from './plugin-services.js';
import type { CreatePluginServicesInput } from './plugin-services.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Минимальные заглушки: тесту нужна только раскладка рантайма. */
function servicesInput(dataDir: string, home?: string | null): CreatePluginServicesInput {
  return {
    dataDir,
    home,
    pluginsConfig: defaultConfig.plugins,
    storage: {},
    orchestrator: { getLlmFilters: () => ({}) },
    promptBlocks: {},
    toolRegistry: {},
    providerLoader: () => null,
    resolveModelCompatibility: () => undefined,
    eventBus: {},
    sessionManager: {},
  } as unknown as CreatePluginServicesInput;
}

describe('createPluginServices: home в раскладке плагинов', () => {
  it('home задан → корень <home>/plugin (lock/settings/installed там же)', () => {
    const { pluginRuntime } = createPluginServices(servicesInput('/tmp/synth-data', '/tmp/synth-home'));
    expect(pluginRuntime.layout.root).toBe(join('/tmp/synth-home', 'plugin'));
    expect(pluginRuntime.layout.lockPath).toBe(join('/tmp/synth-home', 'plugin', 'plugins.lock.json'));
    expect(pluginRuntime.layout.settingsPath).toBe(join('/tmp/synth-home', 'plugin', 'plugins.json'));
    expect(pluginRuntime.layout.installedDir).toBe(join('/tmp/synth-home', 'plugin', 'installed'));
  });

  it('home не задан (и SYNTH_HOME пуст) → корень {dataDir}/plugin', () => {
    vi.stubEnv('SYNTH_HOME', '');
    const { pluginRuntime } = createPluginServices(servicesInput('/tmp/synth-data', null));
    expect(pluginRuntime.layout.root).toBe(join('/tmp/synth-data', 'plugin'));
    expect(pluginRuntime.layout.lockPath).toBe(join('/tmp/synth-data', 'plugin', 'plugins.lock.json'));
  });
});
