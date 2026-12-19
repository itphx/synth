/**
 * Режим предъявления тулов (`tools.mode`: `direct` | `search` | `auto`) —
 * ортогонален политикам `tools.policy`/`mcp.policy`.
 *
 * Покрытие:
 * - `search`: always-on набор остаётся в `tools`, deferred скрыт, загруженный
 *   через `deferredToolsLoaded` появляется;
 * - `auto`: порог `tools.modeThreshold` (токены) — оценка объёма допустимых
 *   тулов выше порога → `search`, иначе `direct`;
 * - `direct`: все допустимые тулы (прежнее поведение);
 * - per-session override `session.settings.toolsMode` перекрывает глобальный;
 * - `tool_search` в ходе: найденные имена попадают в `deferredToolsLoaded`, и
 *   на следующей итерации тул появляется в `tools`;
 * - каталог `tools.catalog` в манифесте: в `search` — volatile-блок, в
 *   `direct` — отсутствует.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatOrchestrator } from './orchestrator.js';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { ProjectStore } from '../storage/project-store.js';
import { EventBus } from '../events/bus.js';
import { ProviderFactory, BaseProvider } from '../providers/base.js';
import type { LLMMessage } from '../providers/base.js';
import type { ContextBuilder } from './context/builder.js';
import type { ContextFileRepository } from '../storage/ports/context-file-repository.js';
import { createToolRegistry } from './tools/index.js';
import { createAgentRegistry } from './agents/index.js';
import { countToolUsage } from './orchestrator/prompt.js';
import { stubContextFiles } from '../test-helpers/storage-stubs.js';
import {
  generateId,
  MessageRole,
  nowISO,
  makeTextPart,
  type Message,
  type Session,
  type SessionMode,
  type ToolsMode,
} from '@itphx/synth-shared';

function makeCtxBuilder(): ContextBuilder {
  return {
    buildSystemPrompt: async () => 'system prompt',
    buildBaseBlocks: async () => [
      { key: 'role', tier: 'stable', order: 10, content: 'system prompt' },
    ],
  } as unknown as ContextBuilder;
}

function makeContextConfig(): ContextFileRepository {
  return stubContextFiles({
    getModePrompt: () => '[MODE]',
    getPlanModePrompt: () => '[PLAN MODE]',
    getModePolicy: () => '[MODE POLICY]',
    getPlanGuide: () => '[PLAN GUIDE]',
  });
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

/** Мок-провайдер: запоминает `tools` каждой итерации; умеет вызвать тул. */
class ModeCaptureProvider extends BaseProvider {
  static lastTools: Array<Record<string, unknown>> | undefined;
  static allTools: Array<Array<Record<string, unknown>> | undefined> = [];
  static lastSystemPrompt: string | undefined;
  static script: Array<{ toolCalls?: Array<{ name: string; args: Record<string, unknown> }>; content?: string }> = [];
  private static _step = 0;

  static configure(script: Array<{ toolCalls?: Array<{ name: string; args: Record<string, unknown> }>; content?: string }>): void {
    ModeCaptureProvider.script = script;
    ModeCaptureProvider._step = 0;
    ModeCaptureProvider.lastTools = undefined;
    ModeCaptureProvider.allTools = [];
    ModeCaptureProvider.lastSystemPrompt = undefined;
  }

  async chat(): Promise<import('@itphx/synth-shared').LLMResponse> {
    return { content: 'ok', model: this.model, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  }

  async *chatAsync(
    _messages: LLMMessage[],
    _systemPrompt?: unknown,
    tools?: Array<Record<string, unknown>>,
  ): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    ModeCaptureProvider.lastTools = tools;
    ModeCaptureProvider.allTools.push(tools);
    ModeCaptureProvider.lastSystemPrompt = typeof _systemPrompt === 'string'
      ? _systemPrompt
      : (_systemPrompt as { text?: string } | undefined)?.text;
    const idx = Math.min(ModeCaptureProvider._step, Math.max(0, ModeCaptureProvider.script.length - 1));
    const step = ModeCaptureProvider.script[idx] ?? {};
    ModeCaptureProvider._step += 1;
    const toolCalls = step.toolCalls?.map((t) => ({
      id: `call_${t.name}_${ModeCaptureProvider._step}`,
      type: 'function',
      function: { name: t.name, arguments: JSON.stringify(t.args) },
    }));
    yield {
      content: step.content ?? '',
      isFinal: true,
      model: this.model,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls,
    };
  }

  getProviderName(): string {
    return 'modecapture';
  }
}

describe('ChatOrchestrator — режим предъявления тулов (tools.mode)', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let projectStore: ProjectStore;
  let projectId: string;
  let orchestrator: ChatOrchestrator;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-orch-mode-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    projectStore = new ProjectStore({ dataDir: tmpDir });
    const project = projectStore.create('Mode', 'u1', { workspace: tmpDir });
    await projectStore.save(project);
    projectId = project.id;
    ModeCaptureProvider.configure([{ content: 'ok' }]);
    ProviderFactory.register('modecapture', ModeCaptureProvider);
    orchestrator = makeOrchestrator();
  });

  function makeOrchestrator(opts: {
    toolsMode?: ToolsMode;
    toolsModeThreshold?: number;
    toolsMaxLoaded?: number;
    /** Доп. встроенные тулы с длинным описанием — раздувают оценку набора в токенах. */
    extraTools?: number;
  } = {}): ChatOrchestrator {
    const toolRegistry = createToolRegistry();
    for (let i = 0; i < (opts.extraTools ?? 0); i += 1) {
      toolRegistry.register({
        name: `bulk_tool_${i}`,
        description: `Bulk tool ${i}. ${'x'.repeat(2000)}`,
        parameters: z.object({}),
        capabilities: [],
        execute: async () => ({ content: 'ok' }),
      });
    }
    return new ChatOrchestrator({
      sessionManager,
      eventBus: new EventBus(),
      contextBuilder: makeCtxBuilder(),
      contextConfig: makeContextConfig(),
      providerLoader: (name: string) =>
        ({
          name,
          type: 'modecapture',
          baseUrl: '',
          apiKey: '',
          defaultModel: 'm',
        }) as unknown as import('@itphx/synth-shared').ProviderConfig,
      defaultWorkingDir: tmpDir,
      projectStore,
      toolRegistry,
      agentRegistry: createAgentRegistry(toolRegistry),
      ...(opts.toolsMode ? { toolsMode: opts.toolsMode } : {}),
      ...(opts.toolsModeThreshold !== undefined ? { toolsModeThreshold: opts.toolsModeThreshold } : {}),
      ...(opts.toolsMaxLoaded !== undefined ? { toolsMaxLoaded: opts.toolsMaxLoaded } : {}),
    });
  }

  afterEach(async () => {
    ProviderFactory['_providers'].delete('modecapture');
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function createSession(opts: {
    mode?: SessionMode;
    toolsMode?: ToolsMode;
    deferredToolsLoaded?: string[];
  } = {}): Promise<Session> {
    return sessionManager.createSession({
      title: 'tools mode',
      projectId,
      settings: {
        provider: 'modecapture',
        model: 'm',
        agentRole: 'fixer',
        ...(opts.toolsMode ? { toolsMode: opts.toolsMode } : {}),
        ...(opts.deferredToolsLoaded ? { deferredToolsLoaded: opts.deferredToolsLoaded } : {}),
      },
    }).then(async (session) => {
      if (opts.mode) {
        session.mode = opts.mode;
        await sessionManager.saveSession(session);
      }
      return session;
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
    return (ModeCaptureProvider.lastTools ?? []).map(
      (t) => (t.function as { name: string }).name,
    );
  }

  it('search: always-on остаётся, deferred скрыт, загруженный появляется', async () => {
    orchestrator = makeOrchestrator({ toolsMode: 'search' });
    const session = await createSession({ deferredToolsLoaded: ['git_status'] });
    await runTurn(session.id);

    const names = toolNames();
    // always-on (по capability): file_read/file_write/search/shell/task/question/todo/runtime
    expect(names).toContain('read_file');
    expect(names).toContain('write_file');
    expect(names).toContain('execute_shell');
    expect(names).toContain('task');
    expect(names).toContain('question');
    expect(names).toContain('todo_write');
    expect(names).toContain('plan_read');
    expect(names).toContain('tool_search');
    // deferred: загруженный виден, остальные скрыты
    expect(names).toContain('git_status');
    expect(names).not.toContain('git_commit');
    expect(names).not.toContain('web_fetch');
    expect(names).not.toContain('pipeline_list');
  });

  it('direct: все допустимые тулы в запросе (прежнее поведение)', async () => {
    orchestrator = makeOrchestrator({ toolsMode: 'direct' });
    const session = await createSession();
    await runTurn(session.id);

    const names = toolNames();
    expect(names).toContain('read_file');
    expect(names).toContain('git_status');
    expect(names).toContain('web_fetch');
    expect(names).toContain('pipeline_list');
    // `tool_search` в direct бесполезен (все тулы уже в запросе) — не показывается.
    expect(names).not.toContain('tool_search');
  });

  it('auto: оценка токенов допустимых тулов выше порога → search', async () => {
    // Порог 50 000 токенов (дефолт): набор раздут доп. тулами (~75k токенов).
    orchestrator = makeOrchestrator({ toolsMode: 'auto', toolsModeThreshold: 50_000, extraTools: 100 });
    const session = await createSession();
    await runTurn(session.id);

    const names = toolNames();
    expect(names).toContain('read_file');
    expect(names).not.toContain('git_status');
    expect(names).not.toContain('web_fetch');
  });

  it('auto: оценка токенов допустимых тулов не выше порога → direct', async () => {
    // Порог по умолчанию — 50 000 токенов: обычный набор тулов (~25k) ниже.
    orchestrator = makeOrchestrator({ toolsMode: 'auto' });
    const session = await createSession();
    await runTurn(session.id);

    const names = toolNames();
    expect(names).toContain('git_status');
    expect(names).toContain('web_fetch');
    expect(names).not.toContain('tool_search');
  });

  it('per-session override перекрывает глобальный режим', async () => {
    orchestrator = makeOrchestrator({ toolsMode: 'search' });
    const session = await createSession({ toolsMode: 'direct' });
    await runTurn(session.id);

    expect(toolNames()).toContain('git_status');
  });

  it('манифест: tools.catalog (volatile) в search, отсутствует в direct', async () => {
    orchestrator = makeOrchestrator({ toolsMode: 'search' });
    const searchSession = await createSession();
    const searchInfo = await orchestrator.getPromptInfo(searchSession);
    const catalog = searchInfo.manifest.entries.find((e) => e.key === 'tools.catalog');
    expect(catalog).toBeDefined();
    expect(catalog!.tier).toBe('volatile');
    expect(catalog!.chars).toBeGreaterThan(0);
    expect(searchInfo.manifest.toolsMode).toBe('search');

    orchestrator = makeOrchestrator({ toolsMode: 'direct' });
    const directSession = await createSession();
    const directInfo = await orchestrator.getPromptInfo(directSession);
    expect(directInfo.manifest.entries.find((e) => e.key === 'tools.catalog')).toBeUndefined();
    expect(directInfo.manifest.toolsMode).toBe('direct');
  });

  it('tool_search в ходе: загруженный тул появляется в tools следующей итерации', async () => {
    orchestrator = makeOrchestrator({ toolsMode: 'search' });
    const session = await createSession();
    ModeCaptureProvider.configure([
      { toolCalls: [{ name: 'tool_search', args: { query: 'git_status' } }] },
      { content: 'готово' },
    ]);
    await runTurn(session.id);

    const after = (await sessionManager.getSession(session.id))!;
    expect(after.settings.deferredToolsLoaded).toEqual(['git_status']);

    // Первая итерация — без git_status, вторая — с ним.
    const first = (ModeCaptureProvider.allTools[0] ?? []).map(
      (t) => (t.function as { name: string }).name,
    );
    const second = (ModeCaptureProvider.allTools[1] ?? []).map(
      (t) => (t.function as { name: string }).name,
    );
    expect(first).not.toContain('git_status');
    expect(second).toContain('git_status');
  });

  /** Блок `tools.catalog` из системного промпта (до следующего блока). */
  function catalogBlock(prompt: string): string {
    const start = prompt.indexOf('[КАТАЛОГ ИНСТРУМЕНТОВ]');
    if (start === -1) return '';
    const rest = prompt.slice(start);
    const next = rest.slice(1).search(/\n\[[А-ЯA-Z]/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  }

  /** История: assistant с `toolCalls` + парные `tool`-результаты (вызовы закрыты). */
  async function addAssistantToolCalls(sessionId: string, names: string[]): Promise<void> {
    const calls = names.map((name, i) => ({
      id: `call_${i}_${name}`,
      type: 'function',
      function: { name, arguments: '{}' },
    }));
    await sessionManager.addMessage(sessionId, {
      id: generateId(),
      role: MessageRole.ASSISTANT,
      seq: 0,
      origin: 'local',
      parts: [],
      content: '',
      toolCalls: calls,
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    });
    for (const call of calls) {
      await sessionManager.addMessage(sessionId, {
        id: generateId(),
        role: MessageRole.TOOL,
        seq: 0,
        origin: 'local',
        parts: [],
        content: 'ok',
        toolCallId: call.id,
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
      });
    }
  }

  it('каталог: usage из истории (assistant.toolCalls) — группа с большим usage идёт первой', async () => {
    orchestrator = makeOrchestrator({ toolsMode: 'search' });
    const session = await createSession();
    await addAssistantToolCalls(session.id, ['git_status', 'git_status', 'git_diff']);
    await runTurn(session.id);

    const block = catalogBlock(ModeCaptureProvider.lastSystemPrompt ?? '');
    const iGit = block.indexOf('## git_read');
    const iWeb = block.indexOf('## web');
    expect(iGit).toBeGreaterThanOrEqual(0);
    expect(iWeb).toBeGreaterThanOrEqual(0);
    // git_read использовалась (3 вызова) — она первая, web (usage=0) — позже.
    expect(iGit).toBeLessThan(iWeb);
  });

  it('каталог: новая сессия (usage=0) — группы идут по размеру desc', async () => {
    orchestrator = makeOrchestrator({ toolsMode: 'search' });
    const session = await createSession();
    await runTurn(session.id);

    const block = catalogBlock(ModeCaptureProvider.lastSystemPrompt ?? '');
    const sections = block.split('\n## ').slice(1);
    const counts = sections.map(
      (section) => section.split('\n').filter((line) => line.startsWith('- ')).length,
    );
    expect(counts.length).toBeGreaterThan(1);
    expect([...counts].sort((a, b) => b - a)).toEqual(counts);
  });
});

describe('countToolUsage', () => {
  function msg(overrides: Partial<Message>): Message {
    return {
      id: generateId(),
      role: MessageRole.ASSISTANT,
      seq: 0,
      origin: 'local',
      parts: [],
      content: '',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      ...overrides,
    };
  }

  it('считает tc.function.name по assistant-сообщениям с toolCalls', () => {
    const usage = countToolUsage([
      msg({
        toolCalls: [
          { id: 'c1', type: 'function', function: { name: 'git_status', arguments: '{}' } },
          { id: 'c2', type: 'function', function: { name: 'git_status', arguments: '{}' } },
          { id: 'c3', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        ],
      }),
      msg({ role: MessageRole.USER, content: 'привет' }),
      msg({ role: MessageRole.TOOL, toolCallId: 'c1', content: 'ok' }),
    ]);
    expect(usage.get('git_status')).toBe(2);
    expect(usage.get('read_file')).toBe(1);
    expect(usage.size).toBe(2);
  });

  it('пропускает disabled и hidden сообщения', () => {
    const usage = countToolUsage([
      msg({
        disabled: true,
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'git_status', arguments: '{}' } }],
      }),
      msg({
        hidden: true,
        toolCalls: [{ id: 'c2', type: 'function', function: { name: 'git_diff', arguments: '{}' } }],
      }),
      msg({
        toolCalls: [{ id: 'c3', type: 'function', function: { name: 'web_fetch', arguments: '{}' } }],
      }),
    ]);
    expect(usage.get('git_status')).toBeUndefined();
    expect(usage.get('git_diff')).toBeUndefined();
    expect(usage.get('web_fetch')).toBe(1);
  });

  it('пустая история — пустая карта', () => {
    expect(countToolUsage([]).size).toBe(0);
  });
});
