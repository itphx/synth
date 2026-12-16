/**
 * ADR-090 (Ф5б-1): единый шов старт-активации плагинов.
 *
 * Проверяем порядок шагов (deploy-установка → активация → синхронизация
 * шаблонов пайплайнов), изоляцию ошибок (сбой одного шага не мешает
 * следующим и не бросает наружу) и no-op без рантайма плагинов.
 */
import { describe, expect, it, vi } from 'vitest';
import { startupPlugins } from './plugin-startup.js';
import type { PluginStartupRuntime } from './plugin-startup.js';

function runtimeMock() {
  const installDeployPlugins = vi.fn(async (_opts?: { actor?: string }) => ({
    installed: [] as string[],
    skipped: [] as string[],
    failed: [] as Array<{ name: string; reason: string }>,
  }));
  const activateInstalled = vi.fn(async (_opts?: { actor?: string }) => [] as Array<{ outcome: string }>);
  const runtime: PluginStartupRuntime = { installDeployPlugins, activateInstalled };
  return { runtime, installDeployPlugins, activateInstalled };
}

describe('startupPlugins (шов старт-активации)', () => {
  it('порядок: installDeployPlugins → activateInstalled → syncPluginPipelines', async () => {
    const order: string[] = [];
    const runtime: PluginStartupRuntime = {
      installDeployPlugins: vi.fn(async () => {
        order.push('deploy');
        return { installed: ['synth-memory'], skipped: [], failed: [] };
      }),
      activateInstalled: vi.fn(async () => {
        order.push('activate');
        return [{ outcome: 'activated' }, { outcome: 'rejected' }];
      }),
    };
    const logs: string[] = [];
    await startupPlugins({
      pluginRuntime: runtime,
      syncPluginPipelines: async () => {
        order.push('sync');
      },
      actor: 'startup',
      log: (message) => logs.push(message),
      warn: (message) => logs.push(`warn:${message}`),
    });

    expect(order).toEqual(['deploy', 'activate', 'sync']);
    expect(logs).toEqual([
      '[plugins] deploy: установлено 1, пропущено 0, ошибок 0',
      '[plugins] активировано: 1, отклонено: 1',
    ]);
  });

  it('ошибка deploy-установки не мешает активации и синхронизации (и не бросает)', async () => {
    const sync = vi.fn(async () => undefined);
    const activate = vi.fn(async () => [] as Array<{ outcome: string }>);
    const warns: string[] = [];
    await startupPlugins({
      pluginRuntime: {
        installDeployPlugins: async () => {
          throw new Error('boom-deploy');
        },
        activateInstalled: activate,
      },
      syncPluginPipelines: sync,
      warn: (message) => warns.push(message),
    });

    expect(activate).toHaveBeenCalledWith({ actor: 'startup' });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(warns).toEqual(['[plugins] установка deploy-плагинов не выполнена: boom-deploy']);
  });

  it('ошибка активации не мешает синхронизации (и не бросает)', async () => {
    const sync = vi.fn(async () => undefined);
    const warns: string[] = [];
    await startupPlugins({
      pluginRuntime: {
        installDeployPlugins: async () => ({ installed: [], skipped: [], failed: [] }),
        activateInstalled: async () => {
          throw new Error('boom-activate');
        },
      },
      syncPluginPipelines: sync,
      warn: (message) => warns.push(message),
    });

    expect(sync).toHaveBeenCalledTimes(1);
    expect(warns).toEqual(['[plugins] старт-активация не выполнена: boom-activate']);
  });

  it('ошибка синхронизации шаблонов логируется предупреждением и не бросает', async () => {
    const warns: string[] = [];
    await expect(
      startupPlugins({
        pluginRuntime: {
          installDeployPlugins: async () => ({ installed: [], skipped: [], failed: [] }),
          activateInstalled: async () => [],
        },
        syncPluginPipelines: async () => {
          throw new Error('boom-sync');
        },
        warn: (message) => warns.push(message),
      }),
    ).resolves.toBeUndefined();

    expect(warns).toEqual(['[pipelines] синхронизация шаблонов плагинов не выполнена: boom-sync']);
  });

  it('пустой pluginRuntime — no-op (синхронизация не вызывается, логов нет)', async () => {
    const sync = vi.fn(async () => undefined);
    const logs: string[] = [];
    await startupPlugins({
      pluginRuntime: undefined,
      syncPluginPipelines: sync,
      log: (message) => logs.push(message),
      warn: (message) => logs.push(message),
    });
    expect(sync).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });

  it('без syncPluginPipelines выполняется только установка и активация', async () => {
    const { runtime, installDeployPlugins, activateInstalled } = runtimeMock();
    await startupPlugins({ pluginRuntime: runtime, log: () => {}, warn: () => {} });
    expect(installDeployPlugins).toHaveBeenCalledTimes(1);
    expect(activateInstalled).toHaveBeenCalledTimes(1);
  });
});
