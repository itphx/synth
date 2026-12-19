/**
 * Режим предъявления тулов `search`: тул `tool_search`.
 *
 * Покрытие:
 * - поиск по имени и по описанию среди deferred-тулов (always-on не попадают);
 * - побочный эффект: найденные имена добавляются в
 *   `session.settings.deferredToolsLoaded` (новые в конец, без дублей);
 * - потолок `tools.maxLoaded` — вытесняются самые старые;
 * - capability-aware: недоступный тул тоже возвращается, с причиной
 *   (`mode`/`role`/`admin_disabled`), а для `role` — с подсказкой
 *   «доступно агентам: …» по реестру агентов;
 * - MCP-тулы — только активных серверов сессии;
 * - отказы: нет реестра/сессии, невалидные аргументы.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ToolCapability, generateId, type ToolContext, type ToolDefinition } from '@itphx/synth-shared';
import { toolSearchTool, firstSentence } from './tool-search.js';
import { createToolRegistry } from './index.js';
import { createAgentRegistry } from '../agents/index.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';

describe('firstSentence', () => {
  it('берёт первое предложение и схлопывает пробелы', () => {
    expect(firstSentence('First sentence. Second one.')).toBe('First sentence.');
    expect(firstSentence('  Много   пробелов\nи перевод  ')).toBe('Много пробелов и перевод');
    expect(firstSentence(undefined)).toBe('');
  });

  it('обрезает длинное предложение с многоточием', () => {
    const long = `${'a'.repeat(300)}.`;
    const result = firstSentence(long);
    expect(result.length).toBeLessThanOrEqual(160);
    expect(result.endsWith('…')).toBe(true);
  });
});

describe('tool_search', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let sessionId: string;
  let registry: ReturnType<typeof createToolRegistry>;
  let agentRegistry: ReturnType<typeof createAgentRegistry>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-tool-search-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    registry = createToolRegistry();
    agentRegistry = createAgentRegistry(registry);
    const session = await sessionManager.createSession({
      title: 'tool search',
      settings: { provider: 'p', model: 'm', agentRole: 'fixer' },
    });
    sessionId = session.id;
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeCtx(extra: Record<string, unknown> = {}, agentRole = 'fixer'): ToolContext {
    return {
      sessionId,
      messageId: generateId(),
      abortSignal: new AbortController().signal,
      agentRole,
      workingDir: tmpDir,
      extra: {
        toolRegistry: registry,
        sessionManager,
        agentRegistry,
        sessionId,
        sessionMode: 'act',
        planMode: 'auto',
        planApproved: false,
        workspaceReady: true,
        runtimeDeps: { git: true, rg: true, sh: true, bash: true, pty: true },
        getSshMode: () => 'tools',
        ...extra,
      },
    };
  }

  async function loaded(): Promise<string[] | undefined> {
    const session = await sessionManager.getSessionMeta(sessionId);
    return session?.settings.deferredToolsLoaded;
  }

  it('находит deferred-тул по имени и добавляет его в deferredToolsLoaded', async () => {
    const result = await toolSearchTool.execute({ query: 'git_status' }, makeCtx());
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('git_status');
    expect(result.metadata?.matches).toEqual(['git_status']);
    expect(await loaded()).toEqual(['git_status']);
  });

  it('находит по описанию (web_fetch/web_search)', async () => {
    const result = await toolSearchTool.execute({ query: 'web' }, makeCtx());
    expect(result.isError).toBeUndefined();
    const matches = result.metadata?.matches as string[];
    expect(matches).toContain('web_fetch');
    expect(matches).toContain('web_search');
    expect(await loaded()).toEqual(matches);
  });

  it('always-on тулы не возвращаются (read_file — always-on)', async () => {
    const result = await toolSearchTool.execute({ query: 'read_file' }, makeCtx());
    expect(result.metadata?.matches).toBeUndefined();
    expect(result.content).toContain('read_file');
    expect(await loaded()).toBeUndefined();
  });

  it('новые имена добавляются в конец, дубли не появляются', async () => {
    await toolSearchTool.execute({ query: 'git_status' }, makeCtx());
    await toolSearchTool.execute({ query: 'web_fetch' }, makeCtx());
    expect(await loaded()).toEqual(['git_status', 'web_fetch']);
    // Повторный поиск уже загруженного переносит его в конец (LRU-порядок).
    await toolSearchTool.execute({ query: 'git_status' }, makeCtx());
    expect(await loaded()).toEqual(['web_fetch', 'git_status']);
  });

  it('потолок maxLoaded: вытесняются самые старые', async () => {
    const ctx = makeCtx({ toolsMaxLoaded: 2 });
    await toolSearchTool.execute({ query: 'git_status' }, ctx);
    await toolSearchTool.execute({ query: 'web_fetch' }, ctx);
    await toolSearchTool.execute({ query: 'pipeline_list' }, ctx);
    expect(await loaded()).toEqual(['web_fetch', 'pipeline_list']);
  });

  it('недоступный по режиму тул возвращается с причиной mode', async () => {
    const result = await toolSearchTool.execute(
      { query: 'git_commit' },
      makeCtx({ sessionMode: 'plan' }),
    );
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('git_commit');
    expect(result.content).toContain('unavailable: mode');
  });

  it('недоступный по роли тул возвращается с причиной role и подсказкой по агентам', async () => {
    const result = await toolSearchTool.execute({ query: 'pipeline_run' }, makeCtx());
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('pipeline_run');
    expect(result.content).toContain('unavailable: role');
    // capability `pipeline` есть у admin/assistant/devops/leader (enabled).
    expect(result.content).toContain('available to agents: admin, assistant, devops, leader');
  });

  it('admin-disabled тул возвращается с причиной admin_disabled', async () => {
    const result = await toolSearchTool.execute(
      { query: 'web_search' },
      makeCtx({ toolsDisabled: { capabilities: [], tools: ['web_search'] } }),
    );
    expect(result.content).toContain('web_search');
    expect(result.content).toContain('unavailable: admin_disabled');
  });

  it('MCP-тулы — только активных серверов сессии', async () => {
    const mcpTool: ToolDefinition = {
      name: 'srvA_deploy',
      description: 'Deploy the service to the cluster.',
      parameters: z.object({}).passthrough(),
      capabilities: [ToolCapability.MCP],
      source: 'mcp',
      mcpServer: 'srvA',
      execute: async () => ({ content: 'ok' }),
    };
    registry.register(mcpTool);

    const active = await toolSearchTool.execute(
      { query: 'deploy' },
      makeCtx({ mcpServers: ['srvA'] }),
    );
    expect(active.metadata?.matches).toEqual(['srvA_deploy']);

    const inactive = await toolSearchTool.execute(
      { query: 'deploy' },
      makeCtx({ mcpServers: [] }),
    );
    expect(inactive.metadata?.matches).toBeUndefined();
  });

  it('limit ограничивает число совпадений', async () => {
    const result = await toolSearchTool.execute({ query: 'synth', limit: 2 }, makeCtx());
    expect((result.metadata?.matches as string[]).length).toBe(2);
  });

  describe('политика available (ADR-071 §2.3)', () => {
    it('available: недоступный по режиму тул не возвращается и не загружается', async () => {
      const result = await toolSearchTool.execute(
        { query: 'git_commit' },
        makeCtx({ sessionMode: 'plan', toolsPolicy: 'available' }),
      );
      expect(result.isError).toBeUndefined();
      expect(result.metadata?.matches).toBeUndefined();
      expect(result.content).toContain('No tools matched');
      expect(result.content).not.toContain('unavailable');
      expect(await loaded()).toBeUndefined();
    });

    it('available: недоступный по роли тул не возвращается', async () => {
      const result = await toolSearchTool.execute(
        { query: 'pipeline_run' },
        makeCtx({ toolsPolicy: 'available' }),
      );
      expect(result.metadata?.matches).toBeUndefined();
      expect(result.content).toContain('No tools matched');
      expect(result.content).not.toContain('unavailable');
      expect(await loaded()).toBeUndefined();
    });

    it('available: доступный тул возвращается и загружается', async () => {
      const result = await toolSearchTool.execute(
        { query: 'git_status' },
        makeCtx({ toolsPolicy: 'available' }),
      );
      expect(result.metadata?.matches).toEqual(['git_status']);
      expect(result.content).toContain('git_status');
      expect(await loaded()).toEqual(['git_status']);
    });

    it('consistency: недоступный тул возвращается с пометкой', async () => {
      const result = await toolSearchTool.execute(
        { query: 'git_commit' },
        makeCtx({ sessionMode: 'plan', toolsPolicy: 'consistency' }),
      );
      expect(result.metadata?.matches).toEqual(['git_commit']);
      expect(result.content).toContain('unavailable: mode');
    });

    it('MCP-слой — по своей политике (mcpPolicy), независимо от toolsPolicy', async () => {
      const mcpTool: ToolDefinition = {
        name: 'srvA_deploy',
        description: 'Deploy the service to the cluster.',
        parameters: z.object({}).passthrough(),
        capabilities: [ToolCapability.MCP],
        source: 'mcp',
        mcpServer: 'srvA',
        execute: async () => ({ content: 'ok' }),
      };
      registry.register(mcpTool);
      // MCP-тул выключен в режиме act настройками сессии → unavailable(mode).
      await sessionManager.mutateMeta(sessionId, (meta) => {
        meta.settings.mcpToolSettings = {
          srvA: { tools: { deploy: { plan: false, act: false } } },
        };
      });

      // mcpPolicy=available → недоступный MCP-тул исключается из выдачи.
      const excluded = await toolSearchTool.execute(
        { query: 'deploy' },
        makeCtx({ mcpServers: ['srvA'], toolsPolicy: 'available', mcpPolicy: 'available' }),
      );
      expect(excluded.metadata?.matches).toBeUndefined();
      expect(excluded.content).not.toContain('srvA_deploy');
      expect(await loaded()).toBeUndefined();

      // toolsPolicy=available, mcpPolicy=consistency → MCP-тул остаётся с пометкой.
      const included = await toolSearchTool.execute(
        { query: 'deploy' },
        makeCtx({ mcpServers: ['srvA'], toolsPolicy: 'available', mcpPolicy: 'consistency' }),
      );
      expect(included.metadata?.matches).toEqual(['srvA_deploy']);
      expect(included.content).toContain('unavailable: mode');
    });
  });

  it('нет совпадений — понятный текст без ошибки', async () => {
    const result = await toolSearchTool.execute({ query: 'zzz-nonexistent' }, makeCtx());
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('zzz-nonexistent');
    expect(await loaded()).toBeUndefined();
  });

  it('невалидные аргументы — ошибка аргументов', async () => {
    const result = await toolSearchTool.execute({ query: '' }, makeCtx());
    expect(result.isError).toBe(true);
  });

  it('нет реестра/сессии — deps_unavailable', async () => {
    const result = await toolSearchTool.execute(
      { query: 'git_status' },
      { ...makeCtx(), extra: {} },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('tool_search');
  });

  it('зарегистрирован в ALL_BUILTIN_TOOLS с capability runtime (always-on)', async () => {
    const { ALL_BUILTIN_TOOLS } = await import('./index.js');
    const tool = ALL_BUILTIN_TOOLS.find((candidate) => candidate.name === 'tool_search');
    expect(tool).toBeDefined();
    expect(tool!.capabilities).toContain(ToolCapability.RUNTIME);
  });
});
