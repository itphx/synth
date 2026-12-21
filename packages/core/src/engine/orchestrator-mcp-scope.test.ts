/**
 * ADR-071 §2.1 (Фаза 1): per-session скоуп MCP-инструментов и разделение слоёв
 * `tools` (встроенные, stable) / `mcp.tools` (MCP, volatile) в манифесте.
 *
 * Проверяем, что две сессии с разными активными наборами MCP-серверов не
 * влияют друг на друга (кросс-сессионная утечка устранена), а исполнение
 * встроенных тулов продолжает работать.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ChatOrchestrator } from './orchestrator.js';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { EventBus } from '../events/bus.js';
import { ProviderFactory, BaseProvider } from '../providers/base.js';
import type { LLMMessage } from '../providers/base.js';
import type { ContextBuilder } from './context/builder.js';
import type { McpManager } from './mcp/index.js';
import { createToolRegistry } from './tools/index.js';
import { createAgentRegistry } from './agents/index.js';
import {
  generateId,
  MessageRole,
  nowISO,
  makeTextPart,
  ToolCapability,
  type Message,
  type Session,
  type ToolDefinition,
} from '@itphx/synth-shared';

function makeCtxBuilder(): ContextBuilder {
  return {
    buildSystemPrompt: async () => 'system prompt',
    buildBaseBlocks: async () => [
      { key: 'role', tier: 'stable', order: 10, content: 'system prompt' },
    ],
  } as unknown as ContextBuilder;
}

function makeUserMessage(content = 'Привет'): Message {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    author: 'user',
    metadata: { stream_id: generateId() },
  };
}

/** Мок-провайдер: запоминает `tools`, переданные в последний chatAsync. */
class ToolCaptureProvider extends BaseProvider {
  static lastTools: Array<Record<string, unknown>> | undefined;

  async chat(): Promise<import('@itphx/synth-shared').LLMResponse> {
    return { content: 'ok', model: this.model, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  }

  async *chatAsync(
    _messages: LLMMessage[],
    _systemPrompt?: unknown,
    tools?: Array<Record<string, unknown>>,
  ): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    ToolCaptureProvider.lastTools = tools;
    yield { content: 'ok', isFinal: true, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, model: this.model };
  }

  getProviderName(): string {
    return 'toolcapture';
  }
}

/** Мок McpManager: лениво регистрирует MCP-тулы активных серверов. */
function makeMockMcpManager(opts: {
  defaultOn?: string[];
  descriptions?: Record<string, string>;
  createdAt?: Record<string, string>;
  connectedAt?: Record<string, string>;
} = {}): McpManager {
  const tools: Record<string, string[]> = { srvA: ['search'], srvB: ['fetch'], projSrv: ['deploy'] };
  const descriptions: Record<string, string> = opts.descriptions ?? {
    srvA: 'Сервер A',
    srvB: 'Сервер B',
    projSrv: 'Проектный сервер',
  };
  const connected = new Set<string>();
  const manager = {
    getConfig() {
      return Object.fromEntries(
        Object.keys(tools).map((name) => [name, { type: 'sse', url: `http://${name}/mcp` }]),
      );
    },
    async refreshExecutorServers() {
      // ADR-077 (шаг B2): состав исполнителя обновляется до расчёта скоупа.
    },
    async ensureToolsLoaded(serverNames: string[], registry: { register(tool: ToolDefinition): void }) {
      for (const server of serverNames) {
        connected.add(server);
        for (const name of tools[server] ?? []) {
          const def: ToolDefinition = {
            name: `${server}_${name}`,
            description: `[MCP:${server}] ${name}`,
            parameters: z.object({}).passthrough(),
            capabilities: [ToolCapability.MCP],
            source: 'mcp',
            mcpServer: server,
            execute: async () => ({ content: 'mcp-result' }),
          };
          registry.register(def);
        }
      }
    },
    getServerStatus(name: string) {
      return connected.has(name) ? 'connected' : 'disconnected';
    },
    getServerOrigin(name: string) {
      // PROP-125: srvB — серверный MCP-сервер гибрида (instance-level);
      // PROP-146: projSrv — проектная запись реестра.
      return name === 'projSrv' ? 'project' : 'instance';
    },
    getServerScopeId(name: string) {
      // PROP-146: проектная запись принадлежит проекту `proj-1`.
      return name === 'projSrv' ? 'proj-1' : null;
    },
    isRemoteServer(name: string) {
      // PROP-125: srvB — серверный MCP-сервер гибрида, srvA — локальный.
      return name === 'srvB';
    },
    getServerError(name: string) {
      // PROP-125: у серверного сервера видна причина (backend офлайн/деградация).
      return name === 'srvB' ? 'relay недоступен: 502' : undefined;
    },
    getServerTrust() {
      return 'builtin';
    },
    getServerAuthor() {
      return null;
    },
    getServerCreatedAt(name: string) {
      return opts.createdAt?.[name];
    },
    getServerConnectedAt(name: string) {
      // Время соединения есть только у реально подключённого сервера.
      return connected.has(name) ? opts.connectedAt?.[name] : undefined;
    },
    isDefaultServer(name: string) {
      return (opts.defaultOn ?? []).includes(name);
    },
    isServerSystemEnabled() {
      return true;
    },
    getServerTools(name: string) {
      if (!connected.has(name)) return null;
      return (tools[name] ?? []).map((tool) => ({
        name: tool,
        description: `${tool} tool`,
        inputSchema: { type: 'object' },
      }));
    },
    getServerDescription(name: string) {
      return descriptions[name];
    },
    getServerInstructions() {
      return undefined;
    },
  };
  return manager as unknown as McpManager;
}

describe('ChatOrchestrator — per-session MCP scope (ADR-071 §2.1)', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let orchestrator: ChatOrchestrator;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-orch-mcp-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    ToolCaptureProvider.lastTools = undefined;
    ProviderFactory.register('toolcapture', ToolCaptureProvider);

    orchestrator = makeOrchestrator(makeMockMcpManager());
  });

  function makeOrchestrator(
    mcpManager: McpManager,
    opts: { projectStore?: { load(id: string): Promise<import('@itphx/synth-shared').Project | null> } } = {},
  ): ChatOrchestrator {
    const toolRegistry = createToolRegistry();
    return new ChatOrchestrator({
      sessionManager,
      eventBus: new EventBus(),
      contextBuilder: makeCtxBuilder(),
      providerLoader: (name: string) =>
        ({
          name,
          type: 'toolcapture',
          baseUrl: '',
          apiKey: '',
          defaultModel: 'm',
        }) as unknown as import('@itphx/synth-shared').ProviderConfig,
      defaultWorkingDir: tmpDir,
      toolRegistry,
      agentRegistry: createAgentRegistry(toolRegistry),
      mcpManager,
      // Тесты проверяют per-session MCP-скоуп (слой `mcp.tools`), а не режим
      // предъявления тулов: фиксируем `direct`, иначе `auto` при 159 встроенных
      // тулах выбирает `search` и MCP-тулы уходят в deferred-набор.
      toolsMode: 'direct',
      ...(opts.projectStore ? { projectStore: opts.projectStore } : {}),
    });
  }

  afterEach(async () => {
    ProviderFactory['_providers'].delete('toolcapture');
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function createSession(
    mcpServers: string[],
    mcpDefaultOn: string[] = [],
    extra: { projectId?: string; title?: string } = {},
  ): Promise<Session> {
    return sessionManager.createSession({
      title: extra.title ?? 'MCP scope',
      ...(extra.projectId ? { projectId: extra.projectId } : {}),
      settings: {
        provider: 'toolcapture',
        model: 'm',
        agentRole: 'fixer',
        mcpServers,
        mcpDefaultOn,
      },
    });
  }

  async function runTurn(sessionId: string): Promise<Session> {
    const msg = makeUserMessage();
    await sessionManager.addMessage(sessionId, msg);
    const fresh = (await sessionManager.getSession(sessionId))!;
    await orchestrator.createProcessMessage()(fresh, msg, new AbortController().signal, () => {});
    return (await sessionManager.getSession(sessionId))!;
  }

  function toolNames(): string[] {
    return (ToolCaptureProvider.lastTools ?? []).map(
      (t) => (t.function as { name: string }).name,
    );
  }

  it('две сессии с разными наборами не влияют друг на друга', async () => {
    const sessionA = await createSession(['srvA']);
    const sessionB = await createSession(['srvB']);

    await runTurn(sessionA.id);
    expect(toolNames()).toContain('srvA_search');
    expect(toolNames()).not.toContain('srvB_fetch');
    expect(toolNames()).toContain('read_file'); // встроенные всегда

    await runTurn(sessionB.id);
    expect(toolNames()).toContain('srvB_fetch');
    expect(toolNames()).not.toContain('srvA_search');

    // Возврат к A: набор A не «затёрт» сессией B.
    await runTurn(sessionA.id);
    expect(toolNames()).toContain('srvA_search');
    expect(toolNames()).not.toContain('srvB_fetch');
  });

  it('порядок в tools: встроенные раньше MCP', async () => {
    const session = await createSession(['srvA']);
    await runTurn(session.id);

    const names = toolNames();
    const iBuiltin = names.indexOf('read_file');
    const iMcp = names.indexOf('srvA_search');
    expect(iBuiltin).toBeGreaterThanOrEqual(0);
    expect(iMcp).toBeGreaterThan(iBuiltin);
  });

  it('getPromptInfo: манифест содержит tools (stable) и mcp.tools (volatile) сессии', async () => {
    const session = await createSession(['srvA']);
    await runTurn(session.id);

    const info = await orchestrator.getPromptInfo(session);

    const toolsEntry = info.manifest.entries.find((e) => e.key === 'tools');
    const mcpEntry = info.manifest.entries.find((e) => e.key === 'mcp.tools');
    expect(toolsEntry).toBeDefined();
    expect(toolsEntry!.tier).toBe('stable');
    expect(toolsEntry!.source).toBe('tools');

    expect(mcpEntry).toBeDefined();
    expect(mcpEntry!.tier).toBe('volatile');
    expect(mcpEntry!.source).toBe('mcp.tools');
    expect(mcpEntry!.chars).toBeGreaterThan(0);

    // MCP не входит в stable-префикс: staticPrefixChars не больше totalChars.
    expect(info.manifest.staticPrefixChars).toBeLessThan(info.manifest.totalChars);
  });

  it('getPromptInfo: mcp.servers/mcp.status (volatile) показывают серверы и статусы', async () => {
    const session = await createSession(['srvA']);
    await runTurn(session.id);

    const info = await orchestrator.getPromptInfo(session);

    const servers = info.manifest.entries.find((e) => e.key === 'mcp.servers');
    expect(servers).toBeDefined();
    expect(servers!.tier).toBe('volatile');
    expect(servers!.chars).toBeGreaterThan(0);

    const status = info.manifest.entries.find((e) => e.key === 'mcp.status');
    expect(status).toBeDefined();
    expect(status!.tier).toBe('volatile');
    expect(status!.chars).toBeGreaterThan(0);

    // ADR-071 §2.3: MCP-блоки не входят в кэшируемый stable-префикс.
    const stableOnly = info.manifest.entries
      .filter((e) => e.tier === 'stable' && e.status !== 'empty')
      .reduce((sum, e) => sum + e.chars, 0);
    expect(info.manifest.staticPrefixChars).toBe(stableOnly);
  });

  it('сессия без активных MCP-серверов не видит MCP-тулы', async () => {
    const session = await createSession([]);
    await runTurn(session.id);
    expect(toolNames()).toContain('read_file');
    expect(toolNames()).not.toContain('srvA_search');
    expect(toolNames()).not.toContain('srvB_fetch');
  });

  it('ADR-071 §2.4: snapshot defaultOn включается, session opt-out отключает', async () => {
    orchestrator = makeOrchestrator(makeMockMcpManager());
    const session = await sessionManager.createSession({
      title: 'opt-out',
      settings: {
        provider: 'toolcapture',
        model: 'm',
        agentRole: 'fixer',
        mcpServers: [],
        mcpDefaultOn: ['srvA'],
        mcpDisabledServers: ['srvA'],
      },
    });
    await runTurn(session.id);

    // srvA включён снапшотом, но сессия сделала opt-out — тулы недоступны.
    expect(toolNames()).toContain('read_file');
    expect(toolNames()).not.toContain('srvA_search');
  });

  it('ADR-071 §2.4: resolveMcpServers отдаёт уровень и причину', async () => {
    orchestrator = makeOrchestrator(makeMockMcpManager());
    const session = await sessionManager.createSession({
      title: 'scope',
      settings: {
        provider: 'toolcapture',
        model: 'm',
        agentRole: 'fixer',
        mcpServers: ['srvB'],
        mcpDefaultOn: ['srvA'],
        mcpDisabledServers: ['srvA'],
      },
    });

    const servers = await orchestrator.resolveMcpServers(session);
    const srvA = servers.find((s) => s.name === 'srvA')!;
    const srvB = servers.find((s) => s.name === 'srvB')!;

    expect(srvA).toMatchObject({ level: 'system', enabled: false, reason: 'session_optout', status: 'disabled' });
    // Сервер ещё не подключался (соединения MCP поднимаются лениво, в начале хода) —
    // это `disconnected`, а не `error`.
    expect(srvB).toMatchObject({ level: 'system', enabled: true, status: 'disconnected' });
    // ADR-071 §2.6: поля для таблицы «MCP» в статистике (автор/тулы).
    expect(srvA.author).toBeNull();
    expect(srvA.tools).toEqual([]);
  });

  it('ADR-071 §2.6: resolveMcpServers отдаёт chars/estTokens/toolDetails подключённого сервера', async () => {
    orchestrator = makeOrchestrator(makeMockMcpManager());
    const session = await createSession([], ['srvA']);
    await runTurn(session.id); // ensureToolsLoaded → srvA подключён

    const servers = await orchestrator.resolveMcpServers(session);
    const srvA = servers.find((s) => s.name === 'srvA')!;
    expect(srvA.chars).toBeGreaterThan(0);
    expect(srvA.estTokens).toBe(Math.ceil(srvA.chars! / 4));
    expect(srvA.ratio).toBe(4);
    expect(srvA.toolDetails).toHaveLength(1);

    const td = srvA.toolDetails![0]!;
    expect(td.name).toBe('search');
    expect(td.chars).toBeGreaterThan(0);
    expect(td.estTokens).toBe(Math.ceil(td.chars / td.ratio));
    expect(td.adminDisabled).toBeUndefined();
  });

  it('ADR-071 §2.6: capability mcp отключает MCP-тулы из запроса и помечает toolDetails', async () => {
    orchestrator = makeOrchestrator(makeMockMcpManager());
    orchestrator.setToolsDisabled({ capabilities: ['mcp'], tools: [] });
    const session = await createSession([], ['srvA']);
    await runTurn(session.id);

    expect(toolNames()).not.toContain('srvA_search');
    const servers = await orchestrator.resolveMcpServers(session);
    const srvA = servers.find((s) => s.name === 'srvA')!;
    expect(srvA.toolDetails![0]!.adminDisabled).toBe(true);
  });

  it('PROP-125: resolveMcpServers отдаёт источник сервера (local/server)', async () => {
    orchestrator = makeOrchestrator(makeMockMcpManager());
    const session = await sessionManager.createSession({
      title: 'source',
      settings: {
        provider: 'toolcapture',
        model: 'm',
        agentRole: 'fixer',
        mcpServers: ['srvA', 'srvB'],
        mcpDefaultOn: ['srvA', 'srvB'],
      },
    });

    const servers = await orchestrator.resolveMcpServers(session);

    expect(servers.find((s) => s.name === 'srvA')!.source).toBe('local');
    expect(servers.find((s) => s.name === 'srvB')!.source).toBe('server');
  });

  it('PROP-125: resolveMcpServers отдаёт причину недоступности (error)', async () => {
    orchestrator = makeOrchestrator(makeMockMcpManager());
    const session = await sessionManager.createSession({
      title: 'error',
      settings: {
        provider: 'toolcapture',
        model: 'm',
        agentRole: 'fixer',
        mcpServers: ['srvA', 'srvB'],
        mcpDefaultOn: ['srvA', 'srvB'],
      },
    });

    const servers = await orchestrator.resolveMcpServers(session);

    // Причина есть только у серверного сервера (PROP-125), у локального — нет.
    expect(servers.find((s) => s.name === 'srvB')!.error).toBe('relay недоступен: 502');
    expect(servers.find((s) => s.name === 'srvA')!.error).toBeUndefined();
  });

  it('resolveMcpServers отдаёт описание сервера (description), пустое — опускает', async () => {
    orchestrator = makeOrchestrator(makeMockMcpManager({ descriptions: { srvA: 'Сервер A' } }));
    const session = await createSession([], ['srvA', 'srvB']);

    const servers = await orchestrator.resolveMcpServers(session);

    expect(servers.find((s) => s.name === 'srvA')!.description).toBe('Сервер A');
    // Сервер без описания — поля description в ответе нет (не пустая строка).
    expect(servers.find((s) => s.name === 'srvB')).toBeDefined();
    expect(servers.find((s) => s.name === 'srvB')!.description).toBeUndefined();
    expect('description' in servers.find((s) => s.name === 'srvB')!).toBe(false);
  });

  it('resolveMcpServers отдаёт createdAt из реестра и connectedAt подключённого сервера', async () => {
    orchestrator = makeOrchestrator(makeMockMcpManager({
      createdAt: { srvA: '2026-01-01T00:00:00.000Z' },
      connectedAt: { srvA: '2026-01-02T00:00:00.000Z' },
    }));
    const session = await createSession([], ['srvA', 'srvB']);
    await runTurn(session.id);

    const servers = await orchestrator.resolveMcpServers(session);
    const srvA = servers.find((s) => s.name === 'srvA')!;
    expect(srvA.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(srvA.connectedAt).toBe('2026-01-02T00:00:00.000Z');

    // У сервера без записи в реестре/времени соединения поля не появляются.
    const srvB = servers.find((s) => s.name === 'srvB')!;
    expect(srvB.createdAt).toBeUndefined();
    expect('createdAt' in srvB).toBe(false);
    expect(srvB.connectedAt).toBeUndefined();
  });

  /** PROP-146: проектная запись реестра видна только сессии своего проекта. */
  it('PROP-146: проектная запись видна только в сессии своего проекта', async () => {
    const projectStore = {
      load: async (id: string) =>
        ({
          id,
          name: `Проект ${id}`,
          ownerId: 'u1',
          members: {},
          description: '',
          currentTask: '',
          invariants: '',
          statusMessages: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }) as import('@itphx/synth-shared').Project,
    };
    orchestrator = makeOrchestrator(makeMockMcpManager(), { projectStore });

    const own = await createSession([], [], { projectId: 'proj-1', title: 'own' });
    const foreign = await createSession([], [], { projectId: 'proj-2', title: 'foreign' });
    const withoutProject = await createSession([], [], { title: 'no-project' });

    const ownServers = await orchestrator.resolveMcpServers(own);
    const projSrv = ownServers.find((s) => s.name === 'projSrv');
    // Свой проект: уровень `project`, включён без сессионного сида и явного включения.
    expect(projSrv).toMatchObject({ level: 'project', enabled: true, origin: 'project', status: 'disconnected' });
    expect(projSrv!.reason).toBeUndefined();
    // В промпт/API сервер идёт коротким именем (оно же — ключ менеджера соединений).
    expect(projSrv!.name).toBe('projSrv');
    expect(projSrv!.trust).toBe('builtin');
    expect(projSrv!.author).toBeNull();
    // instance-записи в той же сессии остаются system-level.
    expect(ownServers.find((s) => s.name === 'srvA')!.level).toBe('system');

    // Чужой проект и сессия без проекта проектной записи не видят вовсе.
    const foreignServers = await orchestrator.resolveMcpServers(foreign);
    expect(foreignServers.find((s) => s.name === 'projSrv')).toBeUndefined();
    const withoutProjectServers = await orchestrator.resolveMcpServers(withoutProject);
    expect(withoutProjectServers.find((s) => s.name === 'projSrv')).toBeUndefined();
    // instance-записи при этом видны как обычно.
    expect(withoutProjectServers.map((s) => s.name)).toContain('srvA');
  });
});
