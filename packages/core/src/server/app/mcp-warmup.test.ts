import { describe, it, expect, vi } from 'vitest';
import {
  collectWarmupMcpServerNames,
  connectMcpServers,
  warmupMcpServers,
  type McpWarmupDeps,
} from './mcp-warmup.js';
import type { McpManager } from '../../engine/mcp/manager.js';
import type { ToolRegistry } from '../../engine/tools/registry.js';
import type { ProjectRepository } from '../../storage/ports/project-repository.js';

/**
 * Прогрев MCP-соединений при старте: после рестарта процесса серверы,
 * включённые по умолчанию, подключаются сами — панель «MCP-серверы» показывает
 * «подключён», а не «не подключён» до первого хода.
 */

interface StubOpts {
  configured: string[];
  systemEnabled: string[];
  defaults: string[];
  projects?: Array<{ mcp?: { defaultOn?: string[] } }>;
}

function makeDeps(opts: StubOpts) {
  const ensureToolsLoaded = vi.fn(async () => {});
  const mcpManager = {
    isServerConfigured: (name: string) => opts.configured.includes(name),
    isServerSystemEnabled: (name: string) => opts.systemEnabled.includes(name),
    ensureToolsLoaded,
  } as unknown as McpManager;
  const toolRegistry = {} as ToolRegistry;
  const deps: McpWarmupDeps = {
    mcpManager,
    mcpRegistryStore: { toDefaultServers: async () => opts.defaults },
    projectStore: opts.projects
      ? ({ list: async () => opts.projects } as unknown as Pick<ProjectRepository, 'list'>)
      : undefined,
    toolRegistry,
  };
  return { deps, ensureToolsLoaded, toolRegistry };
}

describe('collectWarmupMcpServerNames', () => {
  it('объединяет instance-дефолты и проектные defaultOn, отсекая выключенные/неизвестные', async () => {
    const { deps } = makeDeps({
      configured: ['a', 'b', 'c'],
      systemEnabled: ['a', 'c'],
      defaults: ['a', 'b'],
      projects: [{ mcp: { defaultOn: ['b', 'c'] } }],
    });

    const names = await collectWarmupMcpServerNames(deps);

    // b — выключен мастер-флагом; порядок: дефолты реестра, затем проектные.
    expect(names).toEqual(['a', 'c']);
  });

  it('ошибка чтения реестра дефолтов не роняет сбор (best-effort)', async () => {
    const { deps } = makeDeps({ configured: ['c'], systemEnabled: ['c'], defaults: [] });
    deps.mcpRegistryStore = {
      toDefaultServers: async () => {
        throw new Error('disk');
      },
    };
    deps.projectStore = { list: async () => [{ mcp: { defaultOn: ['c'] } }] } as unknown as Pick<ProjectRepository, 'list'>;

    await expect(collectWarmupMcpServerNames(deps)).resolves.toEqual(['c']);
  });
});

describe('warmupMcpServers', () => {
  it('подключает дефолтные серверы через ensureToolsLoaded (статусы станут connected)', async () => {
    const { deps, ensureToolsLoaded, toolRegistry } = makeDeps({
      configured: ['gitea', 'gitverse'],
      systemEnabled: ['gitea', 'gitverse'],
      defaults: ['gitverse'],
      projects: [{ mcp: { defaultOn: ['gitea'] } }],
    });

    const names = await warmupMcpServers(deps);

    expect(names).toEqual(['gitverse', 'gitea']);
    expect(ensureToolsLoaded).toHaveBeenCalledWith(['gitverse', 'gitea'], toolRegistry);
  });

  it('пустой набор — тяжёлый путь не вызывается', async () => {
    const { deps, ensureToolsLoaded } = makeDeps({ configured: [], systemEnabled: [], defaults: [] });

    await expect(warmupMcpServers(deps)).resolves.toEqual([]);
    expect(ensureToolsLoaded).not.toHaveBeenCalled();
  });

  it('ошибка подключения не пробрасывается (старт инстанса не падает)', async () => {
    const { deps, ensureToolsLoaded } = makeDeps({
      configured: ['a'],
      systemEnabled: ['a'],
      defaults: ['a'],
    });
    ensureToolsLoaded.mockRejectedValue(new Error('boom'));

    await expect(warmupMcpServers(deps)).resolves.toEqual([]);
  });
});

describe('connectMcpServers (connect-on-enable)', () => {
  it('подключает только системно включённые сконфигурированные серверы', async () => {
    const { deps, ensureToolsLoaded } = makeDeps({
      configured: ['a', 'b'],
      systemEnabled: ['a', 'b', 'x'],
      defaults: [],
    });

    await connectMcpServers(deps, ['a', 'b', 'missing', 'x', 'a']);

    expect(ensureToolsLoaded).toHaveBeenCalledTimes(1);
    expect(ensureToolsLoaded).toHaveBeenCalledWith(['a', 'b'], deps.toolRegistry);
  });

  it('пустой/чужой список — no-op', async () => {
    const { deps, ensureToolsLoaded } = makeDeps({ configured: ['a'], systemEnabled: ['a'], defaults: [] });

    await connectMcpServers(deps, []);
    await connectMcpServers(deps, ['not-configured']);

    expect(ensureToolsLoaded).not.toHaveBeenCalled();
  });
});
