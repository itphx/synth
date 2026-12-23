/**
 * ADR-095 (шаг 6b-1): собственные тесты подготовки запроса `runProcessSetup`.
 *
 * Проверяются контракты DI-сборки, а не реализация зависимостей:
 *  - нет провайдера → ранний исход через общий `handleLlmFailure`
 *    (`provider_not_found`), дальнейшие шаги не выполняются;
 *  - порядок шагов: провайдер → MCP-скоуп → state-сообщения → промпт →
 *    инструменты → cancel-токен;
 *  - state-сообщения идемпотентны и видны в запросе этого же хода;
 *  - `promptStates` пишутся только при смене generation (init / generation-change /
 *    override), `systemPrompt`-override убирает stable-префикс;
 *  - инструменты: builtin + MCP активных серверов, `stableToolCount` = число
 *    встроенных; MCP-тулы лениво регистрируются до сборки промпта;
 *  - cancel-токен регистрируется и абортит `toolAbortController`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { LLMChunk, LLMResponse, Message, AgentDefinition, Project, ToolForLLM } from '@itphx/synth-shared';
import { stubContextFiles } from '../../../test-helpers/storage-stubs.js';
import { FileStore } from '../../../storage/file-store.js';
import { SessionManager } from '../../../sessions/manager.js';
import { EventBus } from '../../../events/bus.js';
import { DebugCollector } from '../../../debug.js';
import { BaseProvider } from '../../../providers/base.js';
import type { CancellationToken } from '../../../providers/base.js';
import type { ComposedPrompt, ComposerContext, SystemPromptComposer } from '../../context/composer.js';
import type { PromptBlock } from '../../context/prompt-blocks.js';
import type { ToolRegistry } from '../../tools/registry.js';
import type { McpManager } from '../../mcp/manager.js';
import type { McpScopeDecision } from '../../mcp/scope.js';
import { DEFAULT_CHARS_PER_TOKEN } from '../../context/token-ratio.js';
import { t as sm } from '../../system-messages.js';
import {
  collectMemoryPromptContext,
  runProcessSetup,
  type ProcessSetupArgs,
  type ProcessSetupDeps,
} from './process-setup.js';
import { MemoryProviderRegistry } from '../../memory/providers.js';
import type { PluginActivationHandle } from '../../plugins/activation.js';
// Пара агента авторитетна: половина пары достраивается тем же швом, что и в
// `routeProvider`/`task` — тест гоняет **настоящий** резолв, а не мок.
import { resolveAgentModelPair } from '../routing.js';
// ADR-155 (аддендум): шаг закрытия открытых вызовов в начале хода. Тесты гоняют
// настоящий шов (`repairOpenCallsBeforeTurn`) и каталог стратегий восстановления
// (`../tools/index.js`), иначе проверялся бы только факт вызова колбэка.
import '../../tools/index.js';
import { repairOpenCallsBeforeTurn } from '../turn-repair-replay.js';
import { findOpenToolCallsInHistory } from '../turn-repair.js';

class SetupProvider extends BaseProvider {
  async chat(): Promise<LLMResponse> {
    return { content: '', model: this.model, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
  }

  async *chatAsync(): AsyncGenerator<LLMChunk> {
    yield { content: '', isFinal: true, model: this.model };
  }

  getProviderName(): string {
    return 'setup-provider';
  }
}

function tool(name: string): ToolForLLM {
  return { type: 'function', function: { name, description: name, parameters: {} } };
}

/** ADR-160: реестр активных провайдеров памяти (активации с `provides.memory`). */
function memoryRegistry(
  providers: Array<{ name: string; tools?: string[] }>,
): MemoryProviderRegistry {
  return new MemoryProviderRegistry({
    listActivations: () => providers.map((provider) => ({
      plugin: provider.name,
      version: '1.0.0',
      activatedAt: '2026-12-14T00:00:00.000Z',
      provides: {
        memory: { title: provider.name },
        ...(provider.tools ? { tools: provider.tools } : {}),
      },
      disposers: [],
    })) as unknown as PluginActivationHandle[],
  });
}

describe('runProcessSetup', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let events: Array<{ type: string; data: Record<string, unknown> }>;
  let unsubscribe: () => void;
  let debugCollector: DebugCollector;

  const composedBase: ComposedPrompt = {
    system: 'SYSTEM',
    stablePrefix: 'PREFIX',
    blocks: [{ key: 'role', tier: 'stable', order: 10, content: 'role-content' }] as PromptBlock[],
  };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-orch-setup-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    events = [];
    unsubscribe = eventBus.subscribeAll((e) => events.push({ type: e.type, data: e.data }));
    debugCollector = new DebugCollector(false);
  });

  afterEach(async () => {
    unsubscribe();
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function makeSession(settings: Record<string, unknown> = {}): Promise<{ id: string; message: Message }> {
    const session = await sessionManager.createSession({
      title: 'Setup',
      settings: { provider: 'setup-provider', model: 'set-model', agentRole: 'fixer', ...settings } as never,
    });
    const message: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('вопрос')],
      content: 'вопрос',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'user',
      agentRole: 'fixer',
      metadata: { stream_id: 'stream1' },
    };
    await sessionManager.addMessage(session.id, message);
    return { id: session.id, message };
  }

  async function makeArgs(
    sessionId: string,
    message: Message,
    overrides: Partial<ProcessSetupArgs> = {},
  ): Promise<ProcessSetupArgs> {
    // Реальная сессия из хранилища: модуль мутирует её (state-сообщения,
    // promptStates) и сохраняет — подмена объекта исказила бы контракт.
    const session = (await sessionManager.getSession(sessionId))!;
    return {
      session,
      message,
      signal: new AbortController().signal,
      streamStartedAt: Date.now(),
      debugCollector,
      streamId: 'stream1',
      projectForState: null,
      workingDir: tmpDir,
      workspaceReady: true,
      agentDef: undefined,
      effectiveAgentRole: 'fixer',
      effectiveReasoningLevel: undefined,
      sessionMode: 'act',
      planMode: 'auto',
      planApproved: false,
      author: 'user',
      attempt: undefined,
      ...overrides,
    };
  }

  function makeDeps(overrides: Partial<ProcessSetupDeps> = {}): ProcessSetupDeps {
    return {
      routeProvider: vi.fn(async () => ({
        provider: new SetupProvider({ url: '', apiKey: '', model: 'set-model', name: 'session', type: 'setup-provider' }),
        providerName: 'setup-provider',
        modelName: 'set-model',
      })) as never,
      handleLlmFailure: vi.fn(async () => ({ error: 'provider not found', errorType: 'provider_not_found', canRetry: false })) as never,
      contextConfig: stubContextFiles({
        getModePrompt: () => 'MODE_PROMPT',
        getPlanModePrompt: () => 'PLAN_PROMPT',
      }),
      permissionConfig: { rules: {}, askTimeoutMs: 1000 } as never,
      cachePolicy: 'auto',
      resolveMcpDecisions: vi.fn(() => [
        { name: 'srv-on', level: 'system', enabled: true, origin: 'instance' },
        { name: 'srv-off', level: 'system', enabled: false, origin: 'instance' },
      ] as McpScopeDecision[]) as never,
      buildToolSelection: vi.fn(() => ({
        toolsPolicy: 'consistency' as const,
        mcpPolicy: 'consistency' as const,
        select: () => ({ builtin: [tool('read_file')], mcp: [tool('srv-on_ping')] }),
      })) as never,
      collectUnavailableTools: vi.fn(() => []) as never,
      collectSkillsCatalog: vi.fn(async () => undefined) as never,
      resolveProjectInstructions: vi.fn(async () => undefined) as never,
      resolveSchedulerActive: vi.fn(async () => false) as never,
      buildComposerContext: vi.fn(() => ({}) as ComposerContext) as never,
      collectComposerMcpServers: vi.fn(() => undefined) as never,
      interviewEligible: vi.fn(() => false) as never,
      schedulerCurrentTurn: vi.fn(() => false) as never,
      composer: {
        compose: vi.fn(async () => composedBase),
      } as unknown as SystemPromptComposer,
      optimizer: null,
      mcpManager: {
        refreshExecutorServers: vi.fn(async () => {}),
        ensureToolsLoaded: vi.fn(async () => {}),
      } as unknown as McpManager,
      toolRegistry: {} as ToolRegistry,
      lazyInstructions: { seed: vi.fn() } as never,
      instructionsUsage: null,
      eventBus,
      sessionManager,
      loadTokenRatio: vi.fn(async () => undefined) as never,
      registerCancelToken: vi.fn() as never,
      ...overrides,
    };
  }

  it('нет провайдера → ранний исход provider_not_found через handleLlmFailure', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps({ routeProvider: vi.fn(async () => null) as never });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);

    expect(outcome.failed).toBe(true);
    if (outcome.failed) {
      expect(outcome.result).toEqual({ error: 'provider not found', errorType: 'provider_not_found', canRetry: false });
    }
    const [, calledStreamId, error, , ctx] = (deps.handleLlmFailure as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(calledStreamId).toBe('stream1');
    expect((error as Error).message).toBe(sm('router.provider_not_found', { provider: 'setup-provider' }));
    expect(ctx).toMatchObject({ errorType: 'provider_not_found', providerName: 'setup-provider' });

    // Дальнейшие шаги подготовки не выполнялись
    expect(deps.resolveMcpDecisions).not.toHaveBeenCalled();
    expect(deps.composer.compose).not.toHaveBeenCalled();
    expect(deps.registerCancelToken).not.toHaveBeenCalled();
  });

  it('провайдер из сообщения приоритетнее настройки сессии в тексте ошибки', async () => {
    const { id, message } = await makeSession();
    const messageWithProvider = { ...message, provider: 'msg-provider' } as unknown as Message;
    const deps = makeDeps({ routeProvider: vi.fn(async () => null) as never });

    await runProcessSetup(await makeArgs(id, messageWithProvider), deps);

    const error = (deps.handleLlmFailure as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![2];
    expect((error as Error).message).toContain('msg-provider');
  });

  it('провайдер отключён → провайдерская ошибка provider_disabled, а не provider_not_found', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps({
      routeProvider: vi.fn(async () => null) as never,
      providerAvailability: vi.fn(() => 'disabled' as const) as never,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);

    expect(outcome.failed).toBe(true);
    const call = (deps.handleLlmFailure as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const error = call[2] as Error;
    const ctx = call[4] as Record<string, unknown>;
    expect(error.message).toBe(sm('router.provider_disabled', { provider: 'setup-provider' }));
    expect(ctx.errorType).toBe('provider_disabled');
    // Дальнейшие шаги подготовки не выполнялись.
    expect(deps.resolveMcpDecisions).not.toHaveBeenCalled();
    expect(deps.composer.compose).not.toHaveBeenCalled();
  });

  // ADR-156: исчерпание модель-группы — терминальный исход хода (повтор не
  // меняет состав вариантов), а не «провайдер не найден».
  it('модель-группа исчерпана → ранний исход model_group_exhausted без ретраев', async () => {
    const { id, message } = await makeSession({ modelGroup: 'g1' });
    const deps = makeDeps({
      routeProvider: vi.fn(async (
        _session: unknown,
        _message: unknown,
        _level: unknown,
        _debug: unknown,
        _overrides: unknown,
        routeOptions?: { onModelGroupExhausted?: (failure: unknown) => void },
      ) => {
        routeOptions?.onModelGroupExhausted?.({
          code: 'model_group_exhausted',
          groupId: 'g1',
          reasons: [
            { provider: 'p1', model: 'm1', code: 'attempted', reason: 'вариант уже опробован' },
            { provider: 'p2', model: 'm2', code: 'provider_disabled', reason: 'провайдер выключен' },
          ],
        });
        return null;
      }) as never,
      handleLlmFailure: vi.fn(async () => ({ error: 'group exhausted', errorType: 'model_group_exhausted', canRetry: true })) as never,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);

    expect(outcome.failed).toBe(true);
    if (!outcome.failed) return;
    // Код причины сохранён, но повторять ход бессмысленно (`canRetry: false`).
    expect(outcome.result).toEqual({
      error: 'group exhausted',
      errorType: 'model_group_exhausted',
      canRetry: false,
    });
    const call = (deps.handleLlmFailure as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect((call[2] as Error).message).toContain('g1');
    expect((call[4] as Record<string, unknown>).errorType).toBe('model_group_exhausted');
    // Дальнейшие шаги подготовки не выполнялись.
    expect(deps.resolveMcpDecisions).not.toHaveBeenCalled();
    expect(deps.composer.compose).not.toHaveBeenCalled();
  });

  it('модель отключена → fail-closed model_disabled без LLM-вызова', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps({
      resolveModelEnabled: vi.fn(() => false) as never,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);

    expect(outcome.failed).toBe(true);
    const call = (deps.handleLlmFailure as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const error = call[2] as Error;
    const ctx = call[4] as Record<string, unknown>;
    expect(error.message).toBe(sm('router.model_disabled', { provider: 'setup-provider', model: 'set-model' }));
    expect(ctx).toMatchObject({
      errorType: 'model_disabled',
      providerName: 'setup-provider',
      model: 'set-model',
    });
    // До промпта/инструментов/LLM дело не дошло.
    expect(deps.resolveMcpDecisions).not.toHaveBeenCalled();
    expect(deps.composer.compose).not.toHaveBeenCalled();
    expect(deps.registerCancelToken).not.toHaveBeenCalled();
  });

  it('resolveModelEnabled === undefined не блокирует ход', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps({
      resolveModelEnabled: vi.fn(() => undefined) as never,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);

    expect(outcome.failed).toBe(false);
    expect(deps.handleLlmFailure).not.toHaveBeenCalled();
    expect(deps.resolveMcpDecisions).toHaveBeenCalled();
  });

  /**
   * ACL модели (`ModelConfig.access`) на шаге подготовки хода.
   *
   * Шов стоит именно здесь, а не только в HTTP-приёме, потому что через
   * `runProcessSetup` проходят **все** пути: обычный ход, cron/таймеры, фоновые
   * прогоны, steering и `task`. Иначе ограничение обходилось бы путём, который не
   * проверяет приём сообщения.
   */
  it('ACL модели: пара недоступна владельцу → fail-closed model_forbidden без LLM-вызова', async () => {
    const { id, message } = await makeSession();
    const principalSpy = vi.fn(async () => ({ userId: 'u1', roles: ['USER'], groups: [] as string[] }));
    const deps = makeDeps({
      resolveModelAccess: vi.fn(() => ({ access: { allowRoles: ['ADMIN'] } })) as never,
      resolveModelAccessPrincipal: principalSpy as never,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);

    expect(outcome.failed).toBe(true);
    const call = (deps.handleLlmFailure as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const error = call[2] as Error;
    const ctx = call[4] as Record<string, unknown>;
    expect(error.message).toBe(sm('router.model_forbidden', { provider: 'setup-provider', model: 'set-model' }));
    expect(ctx).toMatchObject({
      errorType: 'model_forbidden',
      providerName: 'setup-provider',
      model: 'set-model',
      agentRole: 'fixer',
    });
    // До промпта/инструментов/LLM дело не дошло.
    expect(deps.resolveMcpDecisions).not.toHaveBeenCalled();
    expect(deps.composer.compose).not.toHaveBeenCalled();
    expect(deps.registerCancelToken).not.toHaveBeenCalled();
    // Принципал выводится из владельца **сессии** и получает сообщение хода:
    // снимок ролей/групп едет с ним (ADR-140 Ф2), иначе ACL по группам отказал бы
    // обычному ходу владельца.
    expect(principalSpy).toHaveBeenCalledWith(expect.objectContaining({ id }), message);
  });

  it('ACL модели: принципал не выведен (нет владельца) → ход идёт', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps({
      resolveModelAccess: vi.fn(() => ({ access: { allowRoles: ['ADMIN'] } })) as never,
      resolveModelAccessPrincipal: vi.fn(async () => null) as never,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);

    expect(outcome.failed).toBe(false);
    expect(deps.handleLlmFailure).not.toHaveBeenCalled();
    expect(deps.resolveMcpDecisions).toHaveBeenCalled();
  });

  it('ACL модели: записи каталога нет или резолвер не задан → не блокируем', async () => {
    const { id, message } = await makeSession();
    const restrictedPrincipal = vi.fn(async () => ({ userId: 'u1', roles: ['USER'], groups: [] as string[] }));

    // Записи нет (`undefined`) — отсутствие каталога не повод отказывать.
    const noRecord = makeDeps({
      resolveModelAccess: vi.fn(() => undefined) as never,
      resolveModelAccessPrincipal: restrictedPrincipal as never,
    });
    expect((await runProcessSetup(await makeArgs(id, message), noRecord)).failed).toBe(false);

    // Опция не задана вовсе — поведение прежних версий (герметичные тесты).
    const noHook = makeDeps();
    expect((await runProcessSetup(await makeArgs(id, message), noHook)).failed).toBe(false);
    expect(noHook.handleLlmFailure).not.toHaveBeenCalled();
  });

  it('ACL модели по группам: снимок владельца даёт группу → ход идёт, без группы — отказ', async () => {
    const { id, message } = await makeSession();
    const gate = {
      resolveModelAccess: vi.fn(() => ({ access: { allowGroups: ['g1'] } })) as never,
    };

    const withGroup = makeDeps({
      ...gate,
      resolveModelAccessPrincipal: vi.fn(async () => ({ userId: 'u1', roles: ['USER'], groups: ['g1'] })) as never,
    });
    expect((await runProcessSetup(await makeArgs(id, message), withGroup)).failed).toBe(false);

    const withoutGroup = makeDeps({
      resolveModelAccess: vi.fn(() => ({ access: { allowGroups: ['g1'] } })) as never,
      // Автоматизация/чужой запросивший: групп нет — fail-closed (осознанно).
      resolveModelAccessPrincipal: vi.fn(async () => ({ userId: 'u1', roles: ['USER'], groups: [] as string[] })) as never,
    });
    expect((await runProcessSetup(await makeArgs(id, message), withoutGroup)).failed).toBe(true);
    const call = (withoutGroup.handleLlmFailure as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect((call[4] as Record<string, unknown>).errorType).toBe('model_forbidden');
  });

  it('успешный путь: state-сообщения видны в запросе этого же хода и идемпотентны', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps();

    const first = await runProcessSetup(await makeArgs(id, message), deps);
    expect(first.failed).toBe(false);
    if (first.failed) return;

    // state-сообщения (mode_change + agent_switch) доехали и в историю, и в LLM-запрос
    const llmContents = first.state.baseLlmMessages.map((m) => m.content).join('\n');
    expect(llmContents).toContain('<system-state type="mode_change">');
    expect(llmContents).toContain('MODE_PROMPT');
    expect(llmContents).toContain('<system-state type="agent_switch">');
    expect(first.state.baseLlmMessages[0]!.role).toBe('user');

    const stored = (await sessionManager.getSession(id))!;
    const stateMessages = stored.messages.filter((m) => m.role === MessageRole.SYSTEM);
    expect(stateMessages).toHaveLength(2);

    // Второй ход: состояние не изменилось — новых state-сообщений нет
    const second = await runProcessSetup(await makeArgs(id, message), deps);
    expect(second.failed).toBe(false);
    if (second.failed) return;
    expect((await sessionManager.getSession(id))!.messages.filter((m) => m.role === MessageRole.SYSTEM)).toHaveLength(2);
  });

  it('promptStates: init → generation=1, повтор без изменений не пересобирает состояние', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps();
    // Этап 2b-1: состояние промпта пишется точечной мутацией метаданных
    // (`mutateMeta`), а не полной записью сессии (`saveSession`).
    const metaSpy = vi.spyOn(sessionManager, 'mutateMeta');

    const first = await runProcessSetup(await makeArgs(id, message), deps);
    expect(first.failed).toBe(false);
    if (first.failed) return;

    let stored = (await sessionManager.getSession(id))!;
    expect(stored.promptStates!.fixer).toMatchObject({ generation: 1, reason: 'init', staticPrefix: 'PREFIX' });
    expect(first.state.promptMeta).toMatchObject({ agentRole: 'fixer', generation: 1, expected: 'miss' });
    expect(first.state.finalSystemPrompt).toMatchObject({
      text: 'SYSTEM',
      stablePrefix: 'PREFIX',
      cacheKey: id,
      cachePolicy: 'auto',
    });

    const savesAfterFirst = metaSpy.mock.calls.length;
    const second = await runProcessSetup(await makeArgs(id, message), deps);
    expect(second.failed).toBe(false);
    if (second.failed) return;

    stored = (await sessionManager.getSession(id))!;
    expect(stored.promptStates!.fixer!.generation).toBe(1);
    expect(metaSpy.mock.calls.length).toBe(savesAfterFirst);
    expect(second.state.promptMeta).toMatchObject({ generation: 1, expected: 'hit' });
  });

  it('этап 2b-1: promptStates пишется точечно — история и чужие поля сессии не перезаписываются', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps();
    // Локальный снимок хода читается до конкурентного изменения (как в проде:
    // сессия загружена в начале хода).
    const args = await makeArgs(id, message);
    // Конкурентное изменение — другая вкладка/клиент поменял настройку уже
    // после чтения снимка. Полная запись `saveSession(session)` откатила бы её.
    await sessionManager.mutateMeta(id, (meta) => {
      meta.settings.temperature = 0.9;
    }, { touchUpdatedAt: false });
    const witness: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('свидетель')],
      content: 'свидетель',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    };

    const [outcome] = await Promise.all([
      runProcessSetup(args, deps),
      sessionManager.addMessage(id, witness),
    ]);
    expect(outcome.failed).toBe(false);
    if (outcome.failed) return;

    const stored = (await sessionManager.getSession(id))!;
    // История: сообщение-свидетель (и state-сообщения) на месте.
    expect(stored.messages.map((m) => m.id)).toContain(witness.id);
    // Записан только `promptStates`.
    expect(stored.promptStates!.fixer).toMatchObject({ generation: 1, reason: 'init' });
    // Чужое поле не откатилось к снимку.
    expect(stored.settings.temperature).toBe(0.9);
  });

  it('ADR-160: блоки памяти выбранного провайдера → promptMeta.memory (с provider) и onMemoryContext', async () => {
    const { id, message } = await makeSession();
    const onMemoryContext = vi.fn();
    const registry = memoryRegistry([{ name: 'synth-memory', tools: ['search'] }]);
    const deps = makeDeps({
      onMemoryContext,
      memoryProviders: registry,
      memoryDefaultProvider: 'synth-memory',
    } as Partial<ProcessSetupDeps>);
    deps.composer = {
      compose: vi.fn(async () => ({
        ...composedBase,
        blocks: [
          ...composedBase.blocks,
          {
            key: 'plugin.synth-memory.facts',
            tier: 'context',
            order: 100,
            content: 'FACTS',
            status: 'loaded',
            source: 'provider',
          },
          {
            key: 'plugin.synth-memory.recall',
            tier: 'volatile',
            order: 110,
            content: '',
            status: 'empty',
            source: 'provider',
          },
          // Блок другого провайдера — в promptMeta.memory не попадает.
          {
            key: 'plugin.other-memory.facts',
            tier: 'context',
            order: 120,
            content: 'OTHER',
            status: 'loaded',
            source: 'provider',
          },
        ],
      })),
    } as unknown as SystemPromptComposer;

    const result = await runProcessSetup(await makeArgs(id, message), deps);
    expect(result.failed).toBe(false);
    if (result.failed) return;

    expect(result.state.promptMeta.memory).toEqual({
      provider: 'synth-memory',
      facts: { chars: 5, estTokens: 2, status: 'loaded' },
      recall: { chars: 0, estTokens: 0, status: 'empty' },
    });
    expect(onMemoryContext).toHaveBeenCalledWith([
      { block: 'facts', status: 'loaded', chars: 5 },
      { block: 'recall', status: 'empty', chars: 0 },
    ]);
    // Провайдер передан в композер (выбранный + все активные).
    expect(deps.buildComposerContext).toHaveBeenCalledWith(
      expect.objectContaining({
        memoryProvider: 'synth-memory',
        memoryProviders: ['synth-memory'],
      }),
    );
  });

  it('ADR-160: тулы выбранного провайдера видны, остальных — скрыты (точное совпадение имён)', async () => {
    const { id, message } = await makeSession();
    const select = () => ({
      builtin: [tool('read_file')],
      plugin: [
        tool('plugin_synth_memory_search'),
        tool('plugin_other_memory_search'),
        // Чужой плагин с похожим локальным именем — НЕ провайдер памяти и
        // не скрывается (точный набор имён, а не startsWith).
        tool('plugin_memory_extra_search'),
        tool('plugin_memory_extra_echo'),
        tool('plugin_other_echo'),
      ],
      mcp: [] as ToolForLLM[],
    });
    const registry = memoryRegistry([
      { name: 'synth-memory', tools: ['search'] },
      { name: 'other-memory', tools: ['search'] },
    ]);
    const deps = makeDeps({
      memoryProviders: registry,
      memoryDefaultProvider: 'synth-memory',
      buildToolSelection: vi.fn(() => ({
        toolsPolicy: 'consistency' as const,
        mcpPolicy: 'consistency' as const,
        select,
      })) as never,
    });

    // Дефолт инстанса — выбран synth-memory, его тул виден, other-memory скрыт.
    const selected = await runProcessSetup(await makeArgs(id, message), deps);
    expect(selected.failed).toBe(false);
    if (!selected.failed) {
      const names = (selected.state.tools ?? []).map((t) => t.function.name);
      expect(names).toEqual([
        'read_file',
        'plugin_synth_memory_search',
        'plugin_memory_extra_search',
        'plugin_memory_extra_echo',
        'plugin_other_echo',
      ]);
    }

    // Проект выбрал other-memory — виден его тул, тул synth-memory скрыт.
    const byProject = await runProcessSetup(
      await makeArgs(id, message, {
        projectForState: { id: 'p1', memory: { provider: 'other-memory' } } as Project,
      }),
      deps,
    );
    expect(byProject.failed).toBe(false);
    if (!byProject.failed) {
      const names = (byProject.state.tools ?? []).map((t) => t.function.name);
      expect(names).toContain('plugin_other_memory_search');
      expect(names).not.toContain('plugin_synth_memory_search');
      // memory-extra (не провайдер) не пострадал от фильтра.
      expect(names).toContain('plugin_memory_extra_search');
    }

    // Провайдер не выбран (дефолт пуст, проект без провайдера) — скрыты тулы ВСЕХ провайдеров.
    const noneDeps = makeDeps({
      memoryProviders: registry,
      memoryDefaultProvider: '',
      buildToolSelection: vi.fn(() => ({
        toolsPolicy: 'consistency' as const,
        mcpPolicy: 'consistency' as const,
        select,
      })) as never,
    });
    const none = await runProcessSetup(await makeArgs(id, message), noneDeps);
    expect(none.failed).toBe(false);
    if (!none.failed) {
      const names = (none.state.tools ?? []).map((t) => t.function.name);
      expect(names).not.toContain('plugin_synth_memory_search');
      expect(names).not.toContain('plugin_other_memory_search');
      expect(names).toContain('plugin_memory_extra_search');
      expect(names).toContain('plugin_other_echo');
    }
  });

  it('смена stable-префикса → generation-change (generation=2)', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps();
    await runProcessSetup(await makeArgs(id, message), deps);

    const changed = makeDeps({
      composer: {
        compose: vi.fn(async () => ({ ...composedBase, stablePrefix: 'PREFIX-2' })),
      } as unknown as SystemPromptComposer,
    });
    const outcome = await runProcessSetup(await makeArgs(id, message), changed);
    expect(outcome.failed).toBe(false);

    const stored = (await sessionManager.getSession(id))!;
    expect(stored.promptStates!.fixer).toMatchObject({ generation: 2, reason: 'generation-change', staticPrefix: 'PREFIX-2' });
  });

  it('systemPrompt-override: reason=override, stable-префикс не выставляется', async () => {
    const { id, message } = await makeSession({ systemPrompt: 'мой промпт' });
    const deps = makeDeps();

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);
    expect(outcome.failed).toBe(false);
    if (outcome.failed) return;

    expect(outcome.state.finalSystemPrompt.stablePrefix).toBeUndefined();
    const stored = (await sessionManager.getSession(id))!;
    expect(stored.promptStates!.fixer).toMatchObject({ reason: 'override', staticPrefix: '' });
  });

  it('ADR-090: «вопрос хода» (текст сообщения пользователя) уходит в контекст композера', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps();

    await runProcessSetup(await makeArgs(id, message), deps);

    expect(deps.buildComposerContext).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'вопрос', turnId: 'stream1' }),
    );
  });

  it('ADR-090: системные/state-сообщения в «вопрос хода» не попадают', async () => {
    const { id, message } = await makeSession();
    // Последнее сообщение пользователя — до state-сообщения: state-сообщение
    // не должно перебивать вопрос хода.
    await sessionManager.addMessage(id, {
      id: generateId(),
      role: MessageRole.SYSTEM,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('РЕЖИМ: act')],
      content: 'РЕЖИМ: act',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      metadata: { type: 'mode_change', state: true },
    } as Message);
    const deps = makeDeps();

    await runProcessSetup(await makeArgs(id, message), deps);

    expect(deps.buildComposerContext).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'вопрос' }),
    );
  });

  it('ADR-090: смена содержимого плагинного блока инвалидирует promptStates', async () => {
    const { id, message } = await makeSession();
    const withPluginBlock = (content: string): ComposedPrompt => ({
      ...composedBase,
      blocks: [
        ...composedBase.blocks,
        { key: 'plugin.demo.memory', tier: 'context', order: 100, content, source: 'provider' },
      ] as PromptBlock[],
    });
    const deps = makeDeps({
      composer: {
        compose: vi.fn(async () => withPluginBlock('ПАМЯТЬ-1')),
      } as unknown as SystemPromptComposer,
    });

    await runProcessSetup(await makeArgs(id, message), deps);
    let stored = (await sessionManager.getSession(id))!;
    expect(stored.promptStates!.fixer).toMatchObject({ generation: 1, reason: 'init' });
    // Блок провайдера помечен в состоянии — по нему ведётся отдельный трек.
    expect(stored.promptStates!.fixer!.blocks).toContainEqual(
      expect.objectContaining({ key: 'plugin.demo.memory', provider: true }),
    );

    // Содержимое плагинного блока изменилось, stable-префикс — прежний.
    const changed = makeDeps({
      composer: {
        compose: vi.fn(async () => withPluginBlock('ПАМЯТЬ-2')),
      } as unknown as SystemPromptComposer,
    });
    const outcome = await runProcessSetup(await makeArgs(id, message), changed);
    expect(outcome.failed).toBe(false);

    stored = (await sessionManager.getSession(id))!;
    expect(stored.promptStates!.fixer).toMatchObject({ generation: 2, reason: 'generation-change' });
  });

  it('инструменты: builtin + MCP активных серверов, stableToolCount = число встроенных', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps();

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);
    expect(outcome.failed).toBe(false);
    if (outcome.failed) return;

    expect(outcome.state.activeMcpServers).toEqual(['srv-on']);
    expect(outcome.state.activeMcpSet.has('srv-off')).toBe(false);
    expect(outcome.state.tools!.map((t) => t.function.name)).toEqual(['read_file', 'srv-on_ping']);
    expect(outcome.state.finalSystemPrompt.stableToolCount).toBe(1);
    // MCP-тулы активных серверов грузятся до сборки промпта
    expect(deps.collectComposerMcpServers).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ name: 'srv-on' })]),
    );
    expect((deps.mcpManager as unknown as { ensureToolsLoaded: ReturnType<typeof vi.fn> }).ensureToolsLoaded)
      .toHaveBeenCalledWith(['srv-on'], deps.toolRegistry);
  });

  it('состав серверов исполнителя обновляется ДО расчёта скоупа: найденный сервер попадает в подключаемые', async () => {
    // ADR-077 (шаг B2): если состав исполнителя обновлялся уже внутри
    // `ensureToolsLoaded`, сервер находился в этом ходе, но не попадал в
    // список подключаемых — первый ход агента после раскатки исполнителя
    // уходил без браузерных инструментов (тулы появлялись в следующем ходе).
    const { id, message } = await makeSession();
    let executorKnown = false;
    const order: string[] = [];
    const deps = makeDeps({
      mcpManager: {
        refreshExecutorServers: vi.fn(async () => {
          order.push('refresh');
          executorKnown = true;
        }),
        ensureToolsLoaded: vi.fn(async () => {
          order.push('load');
        }),
      } as unknown as McpManager,
      resolveMcpDecisions: vi.fn(() => {
        order.push('scope');
        return (executorKnown
          ? [
              { name: 'srv-on', level: 'system', enabled: true, origin: 'instance' },
              { name: 'playwright-mcp', level: 'system', enabled: true, origin: 'instance' },
            ]
          : [{ name: 'srv-on', level: 'system', enabled: true, origin: 'instance' }]
        ) as McpScopeDecision[];
      }) as never,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);
    expect(outcome.failed).toBe(false);
    if (outcome.failed) return;

    // Порядок: обновление состава → расчёт скоупа → подключение тулов.
    expect(order).toEqual(['refresh', 'scope', 'load']);
    expect(outcome.state.activeMcpServers).toEqual(['srv-on', 'playwright-mcp']);
    expect((deps.mcpManager as unknown as { ensureToolsLoaded: ReturnType<typeof vi.fn> }).ensureToolsLoaded)
      .toHaveBeenCalledWith(['srv-on', 'playwright-mcp'], deps.toolRegistry);
  });

  it('без реестра инструментов tools не выставляются, MCP не грузится', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps({ toolRegistry: null });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);
    expect(outcome.failed).toBe(false);
    if (outcome.failed) return;
    expect(outcome.state.tools).toBeUndefined();
    expect((deps.mcpManager as unknown as { ensureToolsLoaded: ReturnType<typeof vi.fn> }).ensureToolsLoaded).not.toHaveBeenCalled();
  });

  it('tokenRatio: загруженное значение уходит в Composer, иначе дефолт', async () => {
    const { id, message } = await makeSession();
    const loaded = makeDeps({ loadTokenRatio: vi.fn(async () => 3.2) as never });
    await runProcessSetup(await makeArgs(id, message), loaded);
    expect(loaded.loadTokenRatio).toHaveBeenCalledWith('set-model');
    expect(loaded.buildComposerContext).toHaveBeenCalledWith(expect.objectContaining({ tokenRatio: 3.2 }));

    const fallback = makeDeps();
    await runProcessSetup(await makeArgs(id, message), fallback);
    expect(fallback.buildComposerContext).toHaveBeenCalledWith(
      expect.objectContaining({ tokenRatio: DEFAULT_CHARS_PER_TOKEN }),
    );
  });

  it('cancel-токен: регистрируется, cancel() абортит toolAbortController; pre-aborted signal учитывается', async () => {
    const { id, message } = await makeSession();
    const registered: Array<{ streamId: string; token: CancellationToken }> = [];
    const deps = makeDeps({
      registerCancelToken: vi.fn((streamId: string, token: CancellationToken) => {
        registered.push({ streamId, token });
      }) as never,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);
    expect(outcome.failed).toBe(false);
    if (outcome.failed) return;

    expect(registered).toHaveLength(1);
    expect(registered[0]!.streamId).toBe('stream1');
    expect(outcome.state.cancelToken.cancelled).toBe(false);
    expect(outcome.state.toolAbortController.signal.aborted).toBe(false);

    outcome.state.cancelToken.cancel();
    expect(outcome.state.cancelToken.cancelled).toBe(true);
    expect(outcome.state.toolAbortController.signal.aborted).toBe(true);

    // Гонка с отменой из очереди: signal уже абортирован до входа
    const preAborted = new AbortController();
    preAborted.abort();
    const second = await runProcessSetup(
      await makeArgs(id, message, { signal: preAborted.signal }),
      makeDeps(),
    );
    expect(second.failed).toBe(false);
    if (second.failed) return;
    expect(second.state.cancelToken.cancelled).toBe(true);
  });

  it('проектные инструкции: событие context.instructions_loaded и seed lazy-реестра (только chain)', async () => {
    const { id, message } = await makeSession();
    const seed = vi.fn();
    const deps = makeDeps({
      lazyInstructions: { seed } as never,
      instructionsUsage: null,
      resolveProjectInstructions: vi.fn(async () => ({
        instructions: { files: [] } as never,
        content: 'INSTRUCTIONS',
        files: [
          { path: '/ws/AGENTS.md', chars: 10, truncated: false, scanned: true, blocked: false, kind: 'chain' },
          { path: '/ws/sub/AGENTS.md', chars: 5, truncated: false, scanned: true, blocked: false, kind: 'lazy' },
        ],
      })) as never,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);
    expect(outcome.failed).toBe(false);

    const event = events.find((e) => e.type === 'context.instructions_loaded')!;
    expect(event.data).toMatchObject({ session_id: id, source: 'initial', agent: 'fixer' });
    expect(event.data.files).toHaveLength(2);
    // lazy-реестр сидируется только merged-chain файлами (+ workspace для canonical-ключа)
    expect(seed).toHaveBeenCalledWith(id, ['/ws/AGENTS.md'], tmpDir);
  });

  it('нет проектных инструкций → события и seed нет', async () => {
    const { id, message } = await makeSession();
    const seed = vi.fn();
    const deps = makeDeps({ lazyInstructions: { seed } as never });

    await runProcessSetup(await makeArgs(id, message), deps);

    expect(events.find((e) => e.type === 'context.instructions_loaded')).toBeUndefined();
    expect(seed).not.toHaveBeenCalled();
  });

  it('summary-сообщения уходят в system prompt, но не в messages', async () => {
    const { id, message } = await makeSession();
    const summaryMessage: Message = {
      id: generateId(),
      role: MessageRole.SUMMARY,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('СУММАРИ ИСТОРИИ')],
      content: 'СУММАРИ ИСТОРИИ',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    };
    await sessionManager.addMessage(id, summaryMessage);
    const deps = makeDeps();

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);
    expect(outcome.failed).toBe(false);
    if (outcome.failed) return;

    expect(deps.buildComposerContext).toHaveBeenCalledWith(
      expect.objectContaining({ summaryContent: 'СУММАРИ ИСТОРИИ' }),
    );
    expect(outcome.state.baseLlmMessages.some((m) => m.content.includes('СУММАРИ ИСТОРИИ'))).toBe(false);
  });

  it('роутер вернул решение → оно уходит дальше в состоянии', async () => {
    const { id, message } = await makeSession();
    const decision = { providerName: 'setup-provider', modelName: 'set-model', reason: 'r', strategy: 'default' as const };
    const deps = makeDeps({
      routeProvider: vi.fn(async () => ({
        provider: new SetupProvider({ url: '', apiKey: '', model: 'set-model', type: 'setup-provider' }),
        providerName: 'setup-provider',
        modelName: 'set-model',
        decision,
      })) as never,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);
    expect(outcome.failed).toBe(false);
    if (outcome.failed) return;
    expect(outcome.state.routingDecision).toEqual(decision);
    expect(outcome.state.modelName).toBe('set-model');
    expect(outcome.state.providerName).toBe('setup-provider');
  });

  it('оптимизатор отдаёт урезанную историю — она и уходит в запрос', async () => {
    const { id, message } = await makeSession();
    const extra: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('скрытая оптимизатором')],
      content: 'скрытая оптимизатором',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      metadata: { stream_id: 'other' },
      author: 'user',
    };
    await sessionManager.addMessage(id, extra);
    const deps = makeDeps({
      optimizer: {
        getMessagesForLlm: (session: { messages: Message[] }) =>
          session.messages.filter((m) => m.content !== 'скрытая оптимизатором'),
      } as never,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);
    expect(outcome.failed).toBe(false);
    if (outcome.failed) return;
    expect(outcome.state.baseLlmMessages.some((m) => m.content.includes('скрытая оптимизатором'))).toBe(false);
    expect(outcome.state.messagesForLlm.some((m) => m.content.includes('вопрос'))).toBe(true);
  });

  // --- Переопределения агента (AgentDefinition.provider/model/temperature/topP/topK) ---

  function agentDefWith(overrides: Partial<AgentDefinition>): AgentDefinition {
    return {
      id: 'fixer', displayName: 'Fixer', capabilities: [], enabled: true, isOverridden: false, ...overrides,
    } as AgentDefinition;
  }

  it('agentDef → routeProvider: provider/model/temperature/topP/topK в overrides', async () => {
    const { id, message } = await makeSession();
    const routeProvider = vi.fn(async () => ({
      provider: new SetupProvider({ url: '', apiKey: '', model: 'agent-model', name: 'agent-provider', type: 'setup-provider' }),
      providerName: 'agent-provider',
      modelName: 'agent-model',
    }));
    const deps = makeDeps({ routeProvider: routeProvider as never });
    const agentDef = agentDefWith({
      provider: 'agent-provider', model: 'agent-model', temperature: 0.1, topP: 0.9, topK: 40,
    });

    const outcome = await runProcessSetup(await makeArgs(id, message, { agentDef }), deps);

    expect(outcome.failed).toBe(false);
    expect(routeProvider).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), undefined, expect.anything(),
      { provider: 'agent-provider', model: 'agent-model', temperature: 0.1, topP: 0.9, topK: 40 },
      // ADR-156: колбэк отказа по модель-группе уходит в вызов всегда.
      expect.objectContaining({ onModelGroupExhausted: expect.any(Function) }),
    );

    // Политика пары агента: фиксированная модель агента сохраняется в
    // настройках сессии (`provider`/`model` + `modelSource`), прежняя
    // пользовательская пара — в `modelBeforeAgent`. Сэмплинг агента в
    // настройки не пишется.
    const stored = (await sessionManager.getSession(id))!;
    expect(stored.settings.provider).toBe('agent-provider');
    expect(stored.settings.model).toBe('agent-model');
    expect(stored.settings.modelSource).toBe('agent');
    expect(stored.settings.modelBeforeAgent).toEqual({ provider: 'setup-provider', model: 'set-model' });
    expect(stored.settings.temperature).toBeUndefined();
    expect(stored.settings).not.toHaveProperty('topP');
    expect(stored.settings).not.toHaveProperty('topK');
  });

  it('agentDef с topP/topK = 0 → в overrides их нет (0 = «не задано»)', async () => {
    const { id, message } = await makeSession();
    const routeProvider = vi.fn(async () => ({
      provider: new SetupProvider({ url: '', apiKey: '', model: 'set-model', name: 'session', type: 'setup-provider' }),
      providerName: 'setup-provider',
      modelName: 'set-model',
    }));
    const deps = makeDeps({ routeProvider: routeProvider as never });
    const agentDef = agentDefWith({ temperature: 0, topP: 0, topK: 0 });

    await runProcessSetup(await makeArgs(id, message, { agentDef }), deps);

    expect(routeProvider).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), undefined, expect.anything(),
      { temperature: 0 },
      // ADR-156: колбэк отказа по модель-группе уходит в вызов всегда.
      expect.objectContaining({ onModelGroupExhausted: expect.any(Function) }),
    );
  });

  // ── ADR-155 (аддендум): открытые вызовы закрываются в начале хода ──────────

  /** История с разрывом: `assistant(tool_calls)` без результатов. */
  async function addOpenCall(sessionId: string, callId = 'call_open'): Promise<void> {
    await sessionManager.addMessage(sessionId, {
      id: generateId(),
      role: MessageRole.ASSISTANT,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('думаю')],
      content: 'думаю',
      toolCalls: [{
        id: callId,
        type: 'function',
        function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) },
      }],
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    });
  }

  it('шаг закрытия открытых вызовов не вызывается, когда закрывать нечего', async () => {
    const { id, message } = await makeSession();
    const repairOpenCalls = vi.fn(async () => ({ resolved: 0, replayed: 0, tombstoned: 0, failed: 0 }));
    const deps = makeDeps({ repairOpenCalls: repairOpenCalls as never });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);

    expect(outcome.failed).toBe(false);
    expect(repairOpenCalls).not.toHaveBeenCalled();
  });

  it('без зависимости repairOpenCalls поведение прежнее (шаг пропущен)', async () => {
    const { id, message } = await makeSession();
    await addOpenCall(id);
    const deps = makeDeps();

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);

    expect(outcome.failed).toBe(false);
    if (outcome.failed) return;
    // Разрыв как был: шага нет — историю никто не закрыл.
    const stored = (await sessionManager.getSession(id))!;
    expect(findOpenToolCallsInHistory(stored.messages)).toHaveLength(1);
    // В запросе разрыв закрыт только защитным слоем (`repairToolPairing`):
    // синтетический «результат потерян», переисполнения не было.
    const toolMessages = outcome.state.baseLlmMessages.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]!.content).toBe(sm('tool.result_lost'));
  });

  it('после шага сборка идёт по перечитанной истории: результат replay виден в LLM-сообщениях', async () => {
    const { id, message } = await makeSession();
    await addOpenCall(id, 'call_open');
    const repairOpenCalls = vi.fn(async () => {
      // Настоящий шов: переисполнение read_file (recovery: 'replay').
      return repairOpenCallsBeforeTurn({
        sessionId: id,
        sessionManager,
        eventBus,
        execute: async (call) => ({ content: `REPLAYED:${call.args.path as string}` }),
      });
    });
    const deps = makeDeps({ repairOpenCalls: repairOpenCalls as never });

    const outcome = await runProcessSetup(await makeArgs(id, message), deps);

    expect(outcome.failed).toBe(false);
    if (outcome.failed) return;
    expect(repairOpenCalls).toHaveBeenCalledTimes(1);
    // Провайдер хода передан шагу — переисполнение идёт тем же контуром.
    const turn = (repairOpenCalls.mock.calls[0] as unknown as Array<{ providerName: string }>)[0]!;
    expect(turn.providerName).toBe('setup-provider');

    // Ход собрался по **перечитанной** истории: закрывающий результат в запросе.
    const toolMessages = outcome.state.baseLlmMessages.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]!.content).toBe('REPLAYED:a.txt');
    expect(outcome.state.messagesForLlm.some((m) => m.toolCallId === 'call_open')).toBe(true);
    // Разрыв закрыт и в хранилище.
    expect(findOpenToolCallsInHistory((await sessionManager.getSession(id))!.messages)).toEqual([]);
  });

  // ── Пара агента авторитетна (этап «модель агента») ─────────────────────
  // Недостающая половина резолвится по каталогу/`provider.defaultModel`, а не из
  // сессии/сообщения; не разрешилась — ход не начинается (отказ с кодом причины).

  /** Реестр провайдеров для резолва пары агента. */
  const pairProviderLoader = (name: string) => (name === 'agent-provider'
    ? {
      name: 'agent-provider',
      type: 'setup-provider',
      baseUrl: 'http://localhost:1',
      apiKey: '',
      defaultModel: 'agent-default-model',
    } as never
    : null);

  /** Зависимость `resolveAgentPair` — настоящий резолв на тестовом реестре/каталоге. */
  function resolveAgentPairDep(catalog: string[] = []): ProcessSetupDeps['resolveAgentPair'] {
    return (pair) => resolveAgentModelPair(pair, {
      providerLoader: pairProviderLoader,
      resolveModelProviders: (model) => (catalog.includes(model) ? ['agent-provider'] : []),
    });
  }

  it('пара агента достраивается по реестру и уходит в провайдера (provider → defaultModel)', async () => {
    const { id, message } = await makeSession();
    const routeProvider = vi.fn(async () => ({
      provider: new SetupProvider({ url: '', apiKey: '', model: 'agent-default-model', name: 'agent-provider', type: 'setup-provider' }),
      providerName: 'agent-provider',
      modelName: 'agent-default-model',
    }));
    const deps = makeDeps({
      routeProvider: routeProvider as never,
      resolveAgentPair: resolveAgentPairDep(),
    });
    // Агент задал только провайдера: модель — дефолт **провайдера**, не сессии
    // (сессия — `setup-provider`/`set-model`).
    const agentDef = agentDefWith({ provider: 'agent-provider', temperature: 0.1 });

    const outcome = await runProcessSetup(await makeArgs(id, message, { agentDef }), deps);

    expect(outcome.failed).toBe(false);
    expect(routeProvider).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), undefined, expect.anything(),
      { provider: 'agent-provider', model: 'agent-default-model', temperature: 0.1 },
      // ADR-156: колбэк отказа по модель-группе уходит в вызов всегда.
      expect.objectContaining({ onModelGroupExhausted: expect.any(Function) }),
    );
  });

  it('пара агента достраивается по каталогу (model без provider)', async () => {
    const { id, message } = await makeSession();
    const routeProvider = vi.fn(async () => ({
      provider: new SetupProvider({ url: '', apiKey: '', model: 'agent-model', name: 'agent-provider', type: 'setup-provider' }),
      providerName: 'agent-provider',
      modelName: 'agent-model',
    }));
    const deps = makeDeps({
      routeProvider: routeProvider as never,
      resolveAgentPair: resolveAgentPairDep(['agent-model']),
    });
    const agentDef = agentDefWith({ model: 'agent-model' });

    const outcome = await runProcessSetup(await makeArgs(id, message, { agentDef }), deps);

    expect(outcome.failed).toBe(false);
    expect(routeProvider).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), undefined, expect.anything(),
      { provider: 'agent-provider', model: 'agent-model' },
      // ADR-156: колбэк отказа по модель-группе уходит в вызов всегда.
      expect.objectContaining({ onModelGroupExhausted: expect.any(Function) }),
    );
  });

  it('неразрешимая пара (agent_model_unknown) → отказ с кодом причины, провайдер не создаётся', async () => {
    const { id, message } = await makeSession();
    const routeProvider = vi.fn();
    const handleLlmFailure = vi.fn(async () => ({
      error: 'agent model unknown', errorType: 'agent_model_unknown', canRetry: false,
    }));
    const deps = makeDeps({
      routeProvider: routeProvider as never,
      handleLlmFailure: handleLlmFailure as never,
      resolveAgentPair: resolveAgentPairDep(),
    });
    const agentDef = agentDefWith({ model: 'ghost-model' });

    const outcome = await runProcessSetup(await makeArgs(id, message, { agentDef }), deps);

    expect(outcome.failed).toBe(true);
    expect(routeProvider).not.toHaveBeenCalled();
    const [sessionId, streamId, error, attempt, ctx] = (handleLlmFailure as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(sessionId).toBe(id);
    expect(streamId).toBe('stream1');
    expect(attempt).toBeUndefined();
    expect((error as Error).message).toBe(sm('router.agent_model_unknown', { agent: 'fixer', model: 'ghost-model' }));
    expect(ctx).toMatchObject({
      errorType: 'agent_model_unknown',
      model: 'ghost-model',
      providerName: '',
      agentRole: 'fixer',
    });
    // Дальнейшие шаги подготовки не выполнялись.
    expect(deps.resolveMcpDecisions).not.toHaveBeenCalled();
    expect(deps.composer.compose).not.toHaveBeenCalled();
  });

  it('неразрешимый провайдер агента (agent_provider_unknown) → отказ, провайдер не создаётся', async () => {
    const { id, message } = await makeSession();
    const routeProvider = vi.fn();
    const handleLlmFailure = vi.fn(async () => ({
      error: 'agent provider unknown', errorType: 'agent_provider_unknown', canRetry: false,
    }));
    const deps = makeDeps({
      routeProvider: routeProvider as never,
      handleLlmFailure: handleLlmFailure as never,
      resolveAgentPair: resolveAgentPairDep(),
    });
    const agentDef = agentDefWith({ provider: 'ghost-provider' });

    const outcome = await runProcessSetup(await makeArgs(id, message, { agentDef }), deps);

    expect(outcome.failed).toBe(true);
    expect(routeProvider).not.toHaveBeenCalled();
    const [, , error, , ctx] = (handleLlmFailure as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect((error as Error).message).toBe(sm('router.agent_provider_unknown', {
      agent: 'fixer',
      provider: 'ghost-provider',
    }));
    expect(ctx).toMatchObject({ errorType: 'agent_provider_unknown', providerName: 'ghost-provider' });
  });

  it('неоднозначная пара (agent_model_ambiguous) → отказ с перечнем провайдеров', async () => {
    const { id, message } = await makeSession();
    const routeProvider = vi.fn();
    const handleLlmFailure = vi.fn(async () => ({
      error: 'agent model ambiguous', errorType: 'agent_model_ambiguous', canRetry: false,
    }));
    const deps = makeDeps({
      routeProvider: routeProvider as never,
      handleLlmFailure: handleLlmFailure as never,
      resolveAgentPair: (pair) => resolveAgentModelPair(pair, {
        providerLoader: pairProviderLoader,
        // Модель есть у двух провайдеров — половина пары не выводится.
        resolveModelProviders: () => ['agent-provider', 'other-provider'],
      }),
    });
    const agentDef = agentDefWith({ model: 'shared-model' });

    const outcome = await runProcessSetup(await makeArgs(id, message, { agentDef }), deps);

    expect(outcome.failed).toBe(true);
    expect(routeProvider).not.toHaveBeenCalled();
    const [, , error, , ctx] = (handleLlmFailure as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect((error as Error).message).toBe(sm('router.agent_model_ambiguous', {
      agent: 'fixer',
      model: 'shared-model',
      providers: 'agent-provider, other-provider',
    }));
    expect(ctx).toMatchObject({ errorType: 'agent_model_ambiguous', model: 'shared-model' });
  });

  it('agentDef без переопределений → пустой overrides (прежнее поведение)', async () => {
    const { id, message } = await makeSession();
    const routeProvider = vi.fn(async () => ({
      provider: new SetupProvider({ url: '', apiKey: '', model: 'set-model', name: 'session', type: 'setup-provider' }),
      providerName: 'setup-provider',
      modelName: 'set-model',
    }));
    const deps = makeDeps({ routeProvider: routeProvider as never });

    await runProcessSetup(await makeArgs(id, message, { agentDef: agentDefWith({}) }), deps);

    expect(routeProvider).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), undefined, expect.anything(), {},
      // ADR-156: колбэк отказа по модель-группе уходит в вызов всегда.
      expect.objectContaining({ onModelGroupExhausted: expect.any(Function) }),
    );
  });

  // ── Политика пары агента в настройках сессии ────────────────────────────
  // Фиксированная модель агента сохраняется в `settings.provider`/`model` с
  // маркером `modelSource='agent'`, прежняя пользовательская пара — в
  // `modelBeforeAgent`; переключение на агента без фиксированной модели
  // возвращает прежнюю пару. `@agent`-упоминание другой роли настройки сессии
  // не меняет.

  it('агент с фиксированной моделью → настройки сессии обновляются (provider/model/modelSource)', async () => {
    const { id, message } = await makeSession();
    const routeProvider = vi.fn(async () => ({
      provider: new SetupProvider({ url: '', apiKey: '', model: 'agent-model', name: 'agent-provider', type: 'setup-provider' }),
      providerName: 'agent-provider',
      modelName: 'agent-model',
    }));
    const deps = makeDeps({
      routeProvider: routeProvider as never,
      resolveAgentPair: resolveAgentPairDep(),
    });
    const agentDef = agentDefWith({ provider: 'agent-provider', model: 'agent-model' });

    const outcome = await runProcessSetup(await makeArgs(id, message, { agentDef }), deps);

    expect(outcome.failed).toBe(false);
    const stored = (await sessionManager.getSession(id))!;
    expect(stored.settings.provider).toBe('agent-provider');
    expect(stored.settings.model).toBe('agent-model');
    expect(stored.settings.modelSource).toBe('agent');
    expect(stored.settings.modelBeforeAgent).toEqual({ provider: 'setup-provider', model: 'set-model' });
  });

  it('смена на агента без фиксированной модели → возвращается прежняя пользовательская пара', async () => {
    const { id, message } = await makeSession({
      provider: 'agent-provider',
      model: 'agent-model',
      modelSource: 'agent',
      modelBeforeAgent: { provider: 'setup-provider', model: 'set-model' },
    });
    const routeProvider = vi.fn(async () => ({
      provider: new SetupProvider({ url: '', apiKey: '', model: 'set-model', name: 'setup-provider', type: 'setup-provider' }),
      providerName: 'setup-provider',
      modelName: 'set-model',
    }));
    const deps = makeDeps({ routeProvider: routeProvider as never });

    const outcome = await runProcessSetup(await makeArgs(id, message, { agentDef: agentDefWith({}) }), deps);

    expect(outcome.failed).toBe(false);
    const stored = (await sessionManager.getSession(id))!;
    expect(stored.settings.provider).toBe('setup-provider');
    expect(stored.settings.model).toBe('set-model');
    expect(stored.settings.modelSource).toBe('user');
    expect(stored.settings.modelBeforeAgent).toBeUndefined();
  });

  it('message.agentRole другого агента (@agent) → настройки сессии не меняются', async () => {
    const { id, message } = await makeSession();
    const otherAgentMessage = { ...message, agentRole: 'tester' } as unknown as Message;
    const routeProvider = vi.fn(async () => ({
      provider: new SetupProvider({ url: '', apiKey: '', model: 'agent-model', name: 'agent-provider', type: 'setup-provider' }),
      providerName: 'agent-provider',
      modelName: 'agent-model',
    }));
    const deps = makeDeps({
      routeProvider: routeProvider as never,
      resolveAgentPair: resolveAgentPairDep(),
    });
    const agentDef = agentDefWith({ provider: 'agent-provider', model: 'agent-model' });

    const outcome = await runProcessSetup(
      await makeArgs(id, otherAgentMessage, { agentDef, effectiveAgentRole: 'tester' }),
      deps,
    );

    expect(outcome.failed).toBe(false);
    const stored = (await sessionManager.getSession(id))!;
    expect(stored.settings.provider).toBe('setup-provider');
    expect(stored.settings.model).toBe('set-model');
    expect(stored.settings.modelSource).toBeUndefined();
    expect(stored.settings.modelBeforeAgent).toBeUndefined();
  });

  /**
   * п.13: проектный allowlist моделей (`project.llm.allowedModels`) на шаге
   * подготовки хода.
   *
   * Шов стоит здесь, а не только в HTTP-приёме, по той же причине, что ACL:
   * через `runProcessSetup` проходят все пути (обычный ход, cron/таймеры, фон,
   * steering, `task`), и сессия, созданная до сужения списка, иначе продолжала
   * бы ходить запрещённой парой.
   *
   * Поведение: пара вне списка → **мягкий** фоллбек на дефолт проекта (событие
   * `session.policy.model_substituted`, `kind:'model'`); дефолта нет → отказ
   * `model_forbidden` (fail-closed).
   */
  it('проект: пара вне allowlist + дефолт проекта → подмена и событие session.policy', async () => {
    const { id, message } = await makeSession();
    const routeProvider = vi.fn(async (
      _s: unknown,
      _m: unknown,
      _l: unknown,
      _d: unknown,
      overrides?: { provider?: string; model?: string },
    ) => ({
      provider: new SetupProvider({
        url: '',
        apiKey: '',
        model: overrides?.model ?? 'set-model',
        name: 'x',
        type: overrides?.provider ?? 'setup-provider',
      }),
      providerName: overrides?.provider ?? 'setup-provider',
      modelName: overrides?.model ?? 'set-model',
    }));
    const deps = makeDeps({ routeProvider: routeProvider as never });

    const outcome = await runProcessSetup(await makeArgs(id, message, {
      projectForState: {
        llm: {
          defaultModel: { provider: 'p1', model: 'allowed' },
          allowedModels: [{ provider: 'p1', model: 'allowed' }],
        },
      } as Project,
    }), deps);

    expect(outcome.failed).toBe(false);
    // Пара сессии (`setup-provider/set-model`) вне списка — ход переспросил
    // маршрут у дефолта проекта (второй вызов `routeProvider` с overrides).
    expect(routeProvider).toHaveBeenCalledTimes(2);
    expect(routeProvider.mock.calls[1]![4]).toMatchObject({ provider: 'p1', model: 'allowed' });

    const policy = events.filter((e) => e.type === 'session.policy.model_substituted');
    expect(policy).toHaveLength(1);
    expect(policy[0]!.data).toEqual({
      session_id: id,
      kind: 'model',
      requested: { agent: null, provider: 'setup-provider', model: 'set-model' },
      applied: { agent: null, provider: 'p1', model: 'allowed' },
      source: 'project',
    });
  });

  it('проект: пара вне allowlist без дефолта → fail-closed model_forbidden', async () => {
    const { id, message } = await makeSession();
    const deps = makeDeps();

    const outcome = await runProcessSetup(await makeArgs(id, message, {
      projectForState: {
        llm: { allowedModels: [{ provider: 'p1', model: 'allowed' }] },
      } as Project,
    }), deps);

    expect(outcome.failed).toBe(true);
    const call = (deps.handleLlmFailure as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect((call[2] as Error).message)
      .toBe(sm('router.model_forbidden', { provider: 'setup-provider', model: 'set-model' }));
    expect(call[4]).toMatchObject({ errorType: 'model_forbidden' });
    // До промпта/инструментов/LLM дело не дошло.
    expect(deps.resolveMcpDecisions).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === 'session.policy.model_substituted')).toHaveLength(0);
  });

  it('проект: пара в allowlist → подмены нет (прежний маршрут)', async () => {
    const { id, message } = await makeSession();
    const routeProvider = vi.fn(async () => ({
      provider: new SetupProvider({ url: '', apiKey: '', model: 'set-model', name: 'x', type: 'setup-provider' }),
      providerName: 'setup-provider',
      modelName: 'set-model',
    }));
    const deps = makeDeps({ routeProvider: routeProvider as never });

    const outcome = await runProcessSetup(await makeArgs(id, message, {
      projectForState: {
        llm: {
          defaultModel: { provider: 'p1', model: 'allowed' },
          allowedModels: [{ provider: 'setup-provider', model: 'set-model' }],
        },
      } as Project,
    }), deps);

    expect(outcome.failed).toBe(false);
    expect(routeProvider).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => e.type === 'session.policy.model_substituted')).toHaveLength(0);
  });
});

describe('collectMemoryPromptContext (ADR-160)', () => {
  const factsBlock = (over: Partial<PromptBlock> = {}): PromptBlock => ({
    key: 'plugin.synth-memory.facts',
    tier: 'context',
    order: 100,
    content: 'FACTS',
    status: 'loaded',
    source: 'provider',
    ...over,
  });

  it('factIds из meta блока → meta.facts.factIds (дедуп, без невалидных)', () => {
    const result = collectMemoryPromptContext(
      [factsBlock({ meta: { factIds: ['mem_1', 42, '', '  ', 'mem_2', 'mem_1', null] } })],
      'synth-memory',
    );
    expect(result.meta?.facts).toEqual({
      chars: 5,
      estTokens: 2,
      status: 'loaded',
      // itemCount не передан провайдером — для facts выводится из factIds.length.
      itemCount: 2,
      factIds: ['mem_1', 'mem_2'],
    });
    expect(result.meta?.recall).toBeUndefined();
  });

  it('itemCount из meta блока переносится в meta.facts/meta.recall', () => {
    const recallBlock = (over: Partial<PromptBlock> = {}): PromptBlock => ({
      key: 'plugin.synth-memory.recall',
      tier: 'volatile',
      order: 110,
      content: 'RECALL',
      status: 'loaded',
      source: 'provider',
      ...over,
    });
    const result = collectMemoryPromptContext(
      [
        factsBlock({ meta: { factIds: ['mem_1', 'mem_2'], itemCount: 2 } }),
        recallBlock({ meta: { itemCount: 3 } }),
      ],
      'synth-memory',
    );
    expect(result.meta?.facts).toEqual({
      chars: 5,
      estTokens: 2,
      status: 'loaded',
      itemCount: 2,
      factIds: ['mem_1', 'mem_2'],
    });
    expect(result.meta?.recall).toEqual({
      chars: 6,
      estTokens: 2,
      status: 'loaded',
      itemCount: 3,
    });
  });

  it('itemCount дробный — отбрасывается дробная часть; явный важнее factIds', () => {
    const result = collectMemoryPromptContext(
      [factsBlock({ meta: { factIds: ['mem_1', 'mem_2', 'mem_3'], itemCount: 2.9 } })],
      'synth-memory',
    );
    expect(result.meta?.facts?.itemCount).toBe(2);
  });

  it('без meta/factIds поля factIds отсутствует', () => {
    const noMeta = collectMemoryPromptContext([factsBlock()], 'synth-memory');
    expect(noMeta.meta?.facts).toEqual({ chars: 5, estTokens: 2, status: 'loaded' });
    expect('factIds' in noMeta.meta!.facts!).toBe(false);
    expect('itemCount' in noMeta.meta!.facts!).toBe(false);

    const badIds = collectMemoryPromptContext(
      [factsBlock({ meta: { factIds: 'mem_1' } })],
      'synth-memory',
    );
    expect('factIds' in badIds.meta!.facts!).toBe(false);
    expect('itemCount' in badIds.meta!.facts!).toBe(false);

    const emptyIds = collectMemoryPromptContext(
      [factsBlock({ meta: { factIds: [] } })],
      'synth-memory',
    );
    expect('factIds' in emptyIds.meta!.facts!).toBe(false);
    expect('itemCount' in emptyIds.meta!.facts!).toBe(false);
  });

  it('itemCount нечисловой/невалидный — поля нет (recall); facts падает на factIds.length', () => {
    const recallBlock = (over: Partial<PromptBlock> = {}): PromptBlock => ({
      key: 'plugin.synth-memory.recall',
      tier: 'volatile',
      order: 110,
      content: 'RECALL',
      status: 'loaded',
      source: 'provider',
      ...over,
    });
    for (const meta of [
      undefined,
      {},
      { itemCount: '3' },
      { itemCount: -1 },
      { itemCount: Number.NaN },
      { itemCount: Number.POSITIVE_INFINITY },
    ]) {
      const result = collectMemoryPromptContext(
        [recallBlock(meta ? { meta } : {})],
        'synth-memory',
      );
      expect('itemCount' in result.meta!.recall!).toBe(false);
    }

    // facts без валидного itemCount: есть factIds → itemCount = factIds.length.
    const factsFallback = collectMemoryPromptContext(
      [factsBlock({ meta: { factIds: ['mem_1'], itemCount: -1 } })],
      'synth-memory',
    );
    expect(factsFallback.meta?.facts?.itemCount).toBe(1);
  });
});
