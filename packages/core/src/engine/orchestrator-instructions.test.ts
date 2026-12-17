/**
 * ADR-069 Фаза 1: интеграция проектных инструкций с оркестратором.
 *
 * Проверяем: инструкции попадают в system prompt (блок `instructions`), их
 * изменение инвалидирует `promptStates` (generation bump, т.к. блок в тире
 * `context`), `enabled:false` и сессия без проекта инструкции не грузят.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InstructionsConfig, Message, Project, Session, TokenUsage } from '@itphx/synth-shared';
import { ChatOrchestrator } from './orchestrator.js';
// ADR-095 (шаг O9e): резолв проектных инструкций вынесен в модуль — тест
// проверяет ту же мемоизацию на ход через модульную функцию (проверки те же).
import { resolveProjectInstructions } from './orchestrator/prompt.js';
import type { OrchestratorDepsSource } from './orchestrator/deps-wiring.js';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { EventBus } from '../events/bus.js';
import { createToolRegistry } from './tools/index.js';
import { ProviderFactory, BaseProvider } from '../providers/base.js';
import type { ContextBuilder } from './context/builder.js';
import type { ProjectStoreLike } from '../storage/project-store.js';
import { generateId, MessageRole, nowISO, makeTextPart } from '@itphx/synth-shared';

class InstrProvider extends BaseProvider {
  async chat(): Promise<import('@itphx/synth-shared').LLMResponse> {
    return {
      content: 'ok',
      model: this.model,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    };
  }

  async *chatAsync(): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    const usage: TokenUsage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    yield { content: 'ok', isFinal: true, usage, model: this.model };
  }

  getProviderName(): string {
    return 'instrstub';
  }
}

/**
 * Провайдер для lazy-теста: 1-й вызов — `read_file` в подкаталоге,
 * 2-й — финальный текст.
 */
class LazyToolProvider extends BaseProvider {
  static calls = 0;

  async chat(): Promise<import('@itphx/synth-shared').LLMResponse> {
    return {
      content: 'ok',
      model: this.model,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    };
  }

  async *chatAsync(): AsyncGenerator<import('@itphx/synth-shared').LLMChunk> {
    const usage: TokenUsage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    if (LazyToolProvider.calls === 0) {
      LazyToolProvider.calls++;
      yield {
        content: '',
        isFinal: true,
        usage,
        model: this.model,
        toolCalls: [{
          id: 'call_lazy',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ file_path: 'packages/core/src/index.ts' }),
          },
        }],
      };
      return;
    }
    LazyToolProvider.calls++;
    yield { content: 'готово', isFinal: true, usage, model: this.model, toolCalls: [] };
  }

  getProviderName(): string {
    return 'lazystub';
  }
}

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

function makeInstructionsConfig(overrides: Partial<InstructionsConfig> = {}): InstructionsConfig {
  return {
    enabled: true,
    claudeCompat: true,
    contextCompat: false,
    headRatio: 0.7,
    tailRatio: 0.2,
    maxChars: 60_000,
    totalMaxChars: 524_288,
    windowRatio: 0.06,
    minChars: 20_000,
    maxCharsCeiling: 500_000,
    lazy: {
      enabled: true,
      maxAncestors: 5,
      maxChars: 8_000,
      excludeDirs: ['node_modules', '.git'],
    },
    fetch: { timeoutMs: 5_000, cacheTtlSec: 3_600, maxBytes: 262_144 },
    sources: [],
    excludeProjects: [],
    allowInstallTreeFallback: false,
    ...overrides,
  };
}

describe('ChatOrchestrator — проектные инструкции (ADR-069 Фаза 1)', () => {
  let tmpDir: string;
  let wsDir: string;
  let sessionManager: SessionManager;
  let projectStore: ProjectStoreLike;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-orch-instr-'));
    wsDir = join(tmpDir, 'ws');
    await mkdir(wsDir, { recursive: true });
    await writeFile(join(wsDir, 'AGENTS.md'), 'V1-INSTRUCTIONS', 'utf-8');
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    ProviderFactory.register('instrstub', InstrProvider);
    ProviderFactory.register('lazystub', LazyToolProvider);
    LazyToolProvider.calls = 0;
    projectStore = {
      load: async (id: string) =>
        ({
          id,
          name: 'Proj',
          workspace: wsDir,
          invariants: '',
          plan: { version: 1, updatedAt: nowISO(), columns: [], items: [] },
        }) as unknown as Project,
    };
  });

  afterEach(async () => {
    ProviderFactory['_providers'].delete('instrstub');
    ProviderFactory['_providers'].delete('lazystub');
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeOrchestrator(config?: InstructionsConfig, eventBus?: EventBus): ChatOrchestrator {
    return new ChatOrchestrator({
      sessionManager,
      eventBus: eventBus ?? new EventBus(),
      contextBuilder: makeCtxBuilder(),
      toolRegistry: createToolRegistry(),
      projectStore,
      defaultWorkingDir: wsDir,
      workspacesRoot: tmpDir,
      providerLoader: (name: string) =>
        ({
          name,
          type: name,
          baseUrl: '',
          apiKey: '',
          defaultModel: 'm',
        }) as unknown as import('@itphx/synth-shared').ProviderConfig,
      instructionsConfig: config,
      // ADR-069 Фаза 2a: project-trust гейт — доверяем temp-workspace.
      instructionsTrustedProjectDirs: [wsDir],
    });
  }

  async function createSession(withProject: boolean): Promise<Session> {
    return sessionManager.createSession({
      title: 'Instr',
      projectId: withProject ? 'p1' : undefined,
      settings: { provider: 'instrstub', model: 'm', agentRole: 'fixer' },
    });
  }

  async function runTurn(
    orchestrator: ChatOrchestrator,
    sessionId: string,
    onChunk?: (type: string, data: Record<string, unknown>) => void,
  ): Promise<Session> {
    const msg = makeUserMessage();
    await sessionManager.addMessage(sessionId, msg);
    const fresh = (await sessionManager.getSession(sessionId))!;
    await orchestrator.createProcessMessage()(fresh, msg, new AbortController().signal, onChunk ?? (() => {}));
    return (await sessionManager.getSession(sessionId))!;
  }

  it('грузит AGENTS.md проекта и показывает блок instructions в манифесте', async () => {
    const orchestrator = makeOrchestrator(makeInstructionsConfig());
    const session = await createSession(true);

    const after = await runTurn(orchestrator, session.id);
    expect(after.promptStates!.fixer!.generation).toBe(1);

    const info = await orchestrator.getPromptInfo(after);
    const entry = info.manifest.entries.find((e) => e.key === 'instructions');
    expect(entry).toBeDefined();
    expect(entry!.tier).toBe('context');
    expect(entry!.chars).toBeGreaterThan(0);
  });

  it('смена AGENTS.md инвалидирует promptStates (generation bump) при неизменном stable-префиксе', async () => {
    const orchestrator = makeOrchestrator(makeInstructionsConfig());
    const session = await createSession(true);

    const first = await runTurn(orchestrator, session.id);
    expect(first.promptStates!.fixer!.generation).toBe(1);
    const stablePrefixBefore = first.promptStates!.fixer!.staticPrefix;

    // Контент инструкций изменился; stable-префикс — нет.
    await writeFile(join(wsDir, 'AGENTS.md'), 'V2-INSTRUCTIONS', 'utf-8');

    const second = await runTurn(orchestrator, session.id);
    const state = second.promptStates!.fixer!;
    expect(state.generation).toBe(2);
    expect(state.reason).toBe('generation-change');
    expect(state.staticPrefix).toBe(stablePrefixBefore);

    // Повторный ход с тем же контентом — без нового bump.
    const third = await runTurn(orchestrator, session.id);
    expect(third.promptStates!.fixer!.generation).toBe(2);
  });

  it('instructions.enabled=false: инструкции не грузятся и generation не растёт', async () => {
    const orchestrator = makeOrchestrator(makeInstructionsConfig({ enabled: false }));
    const session = await createSession(true);

    await runTurn(orchestrator, session.id);
    await writeFile(join(wsDir, 'AGENTS.md'), 'V2-INSTRUCTIONS', 'utf-8');
    const second = await runTurn(orchestrator, session.id);

    expect(second.promptStates!.fixer!.generation).toBe(1);
    const info = await orchestrator.getPromptInfo(second);
    expect(info.manifest.entries.find((e) => e.key === 'instructions')).toBeUndefined();
  });

  it('сессия без проекта: проектные инструкции не грузятся (ADR-040)', async () => {
    const orchestrator = makeOrchestrator(makeInstructionsConfig());
    const session = await createSession(false);

    const after = await runTurn(orchestrator, session.id);
    const info = await orchestrator.getPromptInfo(after);
    expect(info.manifest.entries.find((e) => e.key === 'instructions')).toBeUndefined();
  });

  it('systemPrompt override: инструкции не добавляются', async () => {
    const orchestrator = makeOrchestrator(makeInstructionsConfig());
    const session = await sessionManager.createSession({
      title: 'Override',
      projectId: 'p1',
      settings: {
        provider: 'instrstub',
        model: 'm',
        agentRole: 'fixer',
        systemPrompt: 'MY-OVERRIDE',
      },
    });

    const after = await runTurn(orchestrator, session.id);
    const info = await orchestrator.getPromptInfo(after);
    expect(info.manifest.entries.find((e) => e.key === 'instructions')).toBeUndefined();
    expect(info.manifest.entries.find((e) => e.key === 'override')).toBeDefined();
  });

  it('excludeProjects: проект из списка не грузит инструкции', async () => {
    const orchestrator = makeOrchestrator(makeInstructionsConfig({ excludeProjects: ['p1'] }));
    const session = await createSession(true);

    const after = await runTurn(orchestrator, session.id);
    const info = await orchestrator.getPromptInfo(after);
    expect(info.manifest.entries.find((e) => e.key === 'instructions')).toBeUndefined();
  });

  it('lazy-догрузка: инструкции подкаталога в tool result + события context.instructions_loaded', async () => {
    await mkdir(join(wsDir, 'packages', 'core', 'src'), { recursive: true });
    await writeFile(join(wsDir, 'packages', 'core', 'AGENTS.md'), 'CORE-LAZY-RULES', 'utf-8');
    await writeFile(join(wsDir, 'packages', 'core', 'src', 'index.ts'), 'export {}', 'utf-8');

    const bus = new EventBus();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    bus.subscribeAll((event) => {
      events.push({ type: event.type, data: event.data });
    });

    const orchestrator = makeOrchestrator(makeInstructionsConfig(), bus);
    const session = await sessionManager.createSession({
      title: 'Lazy',
      projectId: 'p1',
      settings: { provider: 'lazystub', model: 'm', agentRole: 'fixer' },
    });

    const chunks: Array<{ type: string; data: Record<string, unknown> }> = [];

    await runTurn(orchestrator, session.id, (type, data) => {
      chunks.push({ type, data });
    });

    // Lazy-блок вставлен в результат read_file (tool_call.result идёт через
    // publishChunk, а не EventBus).
    const readResult = chunks.find(
      (c) => c.type === 'tool_call.result' && c.data.name === 'read_file',
    );
    expect(readResult).toBeDefined();
    const content = ((readResult!.data.result as { content: string }).content);
    expect(content).toContain('[Subdirectory context discovered: ./packages/core/AGENTS.md]');
    expect(content).toContain('CORE-LAZY-RULES');

    // События: первичный резолв и lazy-догрузка.
    const instrEvents = events.filter((e) => e.type === 'context.instructions_loaded');
    expect(instrEvents.some((e) => e.data.source === 'initial')).toBe(true);
    const lazyEvent = instrEvents.find((e) => e.data.source === 'lazy');
    expect(lazyEvent).toBeDefined();
    const lazyFiles = lazyEvent!.data.files as Array<{ path: string }>;
    expect(lazyFiles[0]!.path).toBe('./packages/core/AGENTS.md');
  });

  it('R5: мемоизация на время хода — resolver.resolve один раз на turnId', async () => {
    const orchestrator = makeOrchestrator(makeInstructionsConfig());
    const session = await createSession(true);
    const internal = orchestrator as unknown as {
      _instructionsResolver: { resolve: (...args: unknown[]) => Promise<unknown> } | null;
      _depsSource: () => OrchestratorDepsSource;
    };
    const resolver = internal._instructionsResolver!;
    const spy = vi.spyOn(resolver, 'resolve');
    const project = await projectStore.load('p1');

    const call = (turnId: string, workingDir = wsDir) =>
      resolveProjectInstructions(internal._depsSource(), {
        session,
        project,
        workingDir,
        model: 'm',
        language: 'ru',
        turnId,
      });

    const r1 = await call('turn-1');
    const r2 = await call('turn-1');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(r2).toBe(r1);

    // Другой ход — снова резолв.
    await call('turn-2');
    expect(spy).toHaveBeenCalledTimes(2);

    // Смена workspace внутри того же turnId не отдаёт чужой результат.
    const otherWs = join(tmpDir, 'ws2');
    await mkdir(otherWs, { recursive: true });
    await writeFile(join(otherWs, 'AGENTS.md'), 'OTHER-RULES', 'utf-8');
    const r3 = await call('turn-2', otherWs);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(r3?.content).toContain('OTHER-RULES');
  });
});
