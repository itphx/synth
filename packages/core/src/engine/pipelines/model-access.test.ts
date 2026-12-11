/**
 * ADR-101 §4 × (ACL моделей / allowlist проекта / `MODEL_DISABLED`) — шаг
 * пайплайна не ходит в LLM мимо запретов, которые соблюдает ход сессии.
 *
 * Дефект аудита 0.14.0 (F-3, F-4): провайдер шага собирался в
 * `resolvePipelineStepProvider` без единой проверки — пара из
 * `AgentDefinition.provider/model` уходила в LLM, даже если модель закрыта ACL
 * каталога, отсутствует в `project.llm.allowedModels` или выключена
 * администратором; агент шага мог быть исключён из проекта
 * (`project.llm.allowedAgents`).
 *
 * Проверяется контракт шва (`step-access.ts`, вызов из `step-provider.ts`):
 *   • отказ — `PipelineStepProviderError` с кодом причины
 *     (`agent_forbidden`/`model_forbidden`/`model_disabled`);
 *   • отказ случается **до** создания провайдера: ни фабрика, ни `.chat` не
 *     вызываются (иначе «проверка» стоила бы уже потраченных токенов);
 *   • субъект — владелец **проекта** прогона (тот же резолвер, что у хода);
 *   • прогон без проекта — субъекта нет, ACL не применяется (но
 *     `MODEL_DISABLED` работает всегда);
 *   • разрешённая пара проходит без изменений.
 */
import { describe, it, expect, vi } from 'vitest';

import type { AgentDefinition, Project } from '@itphx/synth-shared';
import type { LLMResponse, ProviderConfig as SharedProviderConfig } from '@itphx/synth-shared';

import type { BaseProvider, ProviderConfig } from '../../providers/base.js';
import type { ModelAccessGate } from '../../models/model-access.js';
import type { StepExecutionContext } from './types.js';
import type { PipelineStepContext } from './step-context.js';
import { isStepGateOutcome, PipelineStepProviderError } from './types.js';
import { enforcePipelineStepAccess, type PipelineStepAccessDeps } from './step-access.js';
import {
  resolvePipelineStepProvider,
  type PipelineStepProviderDeps,
} from './step-provider.js';
import { createAgentStepExecutor } from './executors/agent-step.js';
import type { SystemPromptComposer } from '../context/composer.js';

const OWNER = 'u1';

/** Проект-владелец прогона (обязательные поля + секция `llm`). */
function makeProject(llm?: Record<string, unknown>): Project {
  return {
    id: 'p1',
    name: 'Проект',
    ownerId: OWNER,
    members: {},
    description: '',
    currentTask: '',
    invariants: '',
    ...(llm ? { llm } : {}),
  } as Project;
}

/** Гейт ACL: каталог отдаёт одну и ту же запись, роли владельца — из теста. */
function makeGate(
  access: Record<string, unknown> | undefined,
  roles: readonly string[] = ['USER'],
): ModelAccessGate {
  return {
    lookup: () => (access ? { access } as never : undefined),
    ownerRoles: async () => roles,
    isLocalOwner: () => false,
  };
}

describe('enforcePipelineStepAccess — пара и агент шага', () => {
  it('агент вне project.llm.allowedAgents → agent_forbidden', async () => {
    await expect(enforcePipelineStepAccess(
      {
        provider: 'p-a',
        model: 'a-model',
        agentId: 'explore',
        project: makeProject({ allowedAgents: ['assistant'] }),
      },
      undefined,
    )).rejects.toMatchObject({ code: 'agent_forbidden' });
  });

  it('модель вне project.llm.allowedModels → model_forbidden (без подмены)', async () => {
    const error = await enforcePipelineStepAccess(
      {
        provider: 'p-a',
        model: 'a-model',
        project: makeProject({ allowedModels: [{ provider: 'p-b', model: 'b-model' }] }),
      },
      undefined,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(PipelineStepProviderError);
    expect((error as PipelineStepProviderError).code).toBe('model_forbidden');
    expect((error as PipelineStepProviderError).message).toContain('p-a');
  });

  it('модель выключена администратором → model_disabled', async () => {
    const deps: PipelineStepAccessDeps = { resolveModelEnabled: () => false };
    await expect(enforcePipelineStepAccess(
      { provider: 'p-a', model: 'a-model', project: makeProject() },
      deps,
    )).rejects.toMatchObject({ code: 'model_disabled' });
  });

  it('ACL каталога: роли владельца проекта решают (USER вне allowRoles → отказ)', async () => {
    const deps: PipelineStepAccessDeps = {
      modelAccess: makeGate({ allowRoles: ['ADMIN'] }, ['USER']),
    };
    await expect(enforcePipelineStepAccess(
      { provider: 'p-a', model: 'a-model', project: makeProject() },
      deps,
    )).rejects.toMatchObject({ code: 'model_forbidden' });
  });

  it('ACL каталога: bypass-роль владельца (ADMIN) проходит', async () => {
    const deps: PipelineStepAccessDeps = {
      modelAccess: makeGate({ allowRoles: ['ADMIN'] }, ['ADMIN']),
    };
    await expect(enforcePipelineStepAccess(
      { provider: 'p-a', model: 'a-model', project: makeProject() },
      deps,
    )).resolves.toBeUndefined();
  });

  it('без проекта субъекта нет — ACL не применяется, MODEL_DISABLED применяется', async () => {
    const gate = makeGate({ allowRoles: ['ADMIN'] }, ['USER']);
    await expect(enforcePipelineStepAccess(
      { provider: 'p-a', model: 'a-model' },
      { modelAccess: gate },
    )).resolves.toBeUndefined();

    await expect(enforcePipelineStepAccess(
      { provider: 'p-a', model: 'a-model' },
      { modelAccess: gate, resolveModelEnabled: () => false },
    )).rejects.toMatchObject({ code: 'model_disabled' });
  });

  it('разрешённая пара и агент проходят проверку', async () => {
    await expect(enforcePipelineStepAccess(
      {
        provider: 'p-a',
        model: 'a-model',
        agentId: 'assistant',
        project: makeProject({
          allowedAgents: ['assistant'],
          allowedModels: [{ provider: 'p-a', model: 'a-model' }],
        }),
      },
      { modelAccess: makeGate(undefined), resolveModelEnabled: () => true },
    )).resolves.toBeUndefined();
  });
});

// ─── Шов в резолвере провайдера шага (единственная точка создания) ───────────

function fakeProvider(label: string): BaseProvider {
  return { name: label, model: label } as unknown as BaseProvider;
}

function sharedConfig(name: string): SharedProviderConfig {
  return {
    name,
    type: 'generic',
    baseUrl: `http://${name}.local`,
    enabled: true,
  } as SharedProviderConfig;
}

interface Harness {
  deps: PipelineStepProviderDeps<SharedProviderConfig>;
  createProvider: ReturnType<typeof vi.fn>;
}

function makeHarness(access?: PipelineStepAccessDeps): Harness {
  const createProvider = vi.fn(
    (name: string) => fakeProvider(name),
  );
  const deps: PipelineStepProviderDeps<SharedProviderConfig> = {
    resolveLlmDefaults: async () => ({ provider: 'p-a', model: 'a-model' }),
    loadProviderConfig: (name: string) => (name === 'p-a' ? sharedConfig('p-a') : null),
    toProviderConfig: (shared: SharedProviderConfig, model: string): ProviderConfig => ({
      name: shared.name,
      type: shared.type ?? 'generic',
      url: shared.baseUrl ?? '',
      apiKey: '',
      model,
    }),
    createProvider,
    ...(access ? { access } : {}),
  };
  return { deps, createProvider };
}

/** `AgentDefinition` шага (пары достаточно) + проект в контексте шага. */
function makeCtx(agent?: Partial<AgentDefinition>, project?: Project): Pick<StepExecutionContext, 'step'> {
  return {
    step: {
      project,
      ...(agent ? { agent: { id: 'assistant', ...agent } as unknown as AgentDefinition } : {}),
    } as unknown as PipelineStepContext,
  };
}

describe('resolvePipelineStepProvider — политика доступа до создания провайдера', () => {
  it('модель вне allowlist проекта → отказ model_forbidden, провайдер не создан', async () => {
    const h = makeHarness();

    const error = await resolvePipelineStepProvider(
      makeCtx(
        { provider: 'p-a', model: 'a-model' },
        makeProject({ allowedModels: [{ provider: 'p-b', model: 'b-model' }] }),
      ),
      h.deps,
    ).catch((err: unknown) => err);

    expect((error as PipelineStepProviderError).code).toBe('model_forbidden');
    expect(h.createProvider).not.toHaveBeenCalled();
  });

  it('ACL каталога запрещает модель владельцу проекта → отказ до создания провайдера', async () => {
    const h = makeHarness({ modelAccess: makeGate({ allowRoles: ['ADMIN'] }, ['USER']) });

    const error = await resolvePipelineStepProvider(
      makeCtx({ provider: 'p-a', model: 'a-model' }, makeProject()),
      h.deps,
    ).catch((err: unknown) => err);

    expect((error as PipelineStepProviderError).code).toBe('model_forbidden');
    expect(h.createProvider).not.toHaveBeenCalled();
  });

  it('выключенная модель → model_disabled, провайдер не создан', async () => {
    const h = makeHarness({ resolveModelEnabled: () => false });

    const error = await resolvePipelineStepProvider(
      makeCtx({ provider: 'p-a', model: 'a-model' }, makeProject()),
      h.deps,
    ).catch((err: unknown) => err);

    expect((error as PipelineStepProviderError).code).toBe('model_disabled');
    expect(h.createProvider).not.toHaveBeenCalled();
  });

  it('агент шага вне allowlist проекта → agent_forbidden', async () => {
    const h = makeHarness();
    const ctx = makeCtx(
      { id: 'explore', provider: 'p-a', model: 'a-model' },
      makeProject({ allowedAgents: ['assistant'] }),
    );

    const error = await resolvePipelineStepProvider(ctx, h.deps).catch((err: unknown) => err);

    expect((error as PipelineStepProviderError).code).toBe('agent_forbidden');
    expect(h.createProvider).not.toHaveBeenCalled();
  });

  it('разрешённая пара создаёт провайдера (поведение не изменилось)', async () => {
    const h = makeHarness({ modelAccess: makeGate(undefined), resolveModelEnabled: () => true });

    const provider = await resolvePipelineStepProvider(
      makeCtx({ provider: 'p-a', model: 'a-model' }, makeProject()),
      h.deps,
    );

    expect(provider).not.toBeNull();
    expect(h.createProvider).toHaveBeenCalledTimes(1);
  });
});

// ─── Шаг целиком: отказ исполнения, LLM не вызывается ───────────────────────

function makeComposer(): SystemPromptComposer {
  return {
    compose: vi.fn(async () => ({
      system: 'SYSTEM',
      stablePrefix: 'SYSTEM',
      blocks: [],
    })),
  } as unknown as SystemPromptComposer;
}

describe('agent-шаг пайплайна — отказ по политике доступа', () => {
  function makeCtxForStep(project: Project, deps: PipelineStepProviderDeps<SharedProviderConfig>) {
    const chat = vi.fn(async (): Promise<LLMResponse> => ({
      content: 'ответ',
      model: 'a-model',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }));
    const provider = { ...fakeProvider('p-a'), chat } as unknown as BaseProvider;
    const withChat = { ...deps, createProvider: () => provider };

    return {
      chat,
      ctx: {
        runId: 'prun_1',
        pipelineId: 'p1',
        version: 1,
        node: { id: 'step1', kind: 'agent', agent: 'assistant' },
        spec: {
          id: 'p1',
          name: 'Пайплайн',
          version: 1,
          status: 'published',
          mode: 'act',
          nodes: [{ id: 'step1', kind: 'agent', agent: 'assistant' }],
          exits: [{ kind: 'none' }],
        },
        trigger: { kind: 'manual' },
        input: {},
        vars: {},
        signal: new AbortController().signal,
        attempt: 1,
        mode: 'act',
        projectId: project.id,
        step: {
          project,
          agent: { id: 'assistant', provider: 'p-a', model: 'a-model' } as unknown as AgentDefinition,
          workspaceReady: true,
          mode: 'act',
          language: 'ru',
          tools: [],
          availableTools: [],
          unavailableTools: [],
          mcpServers: [],
          mcpDecisions: [],
        } as unknown as PipelineStepContext,
        llm: {
          composer: makeComposer(),
          resolveProvider: (stepCtx: StepExecutionContext) =>
            resolvePipelineStepProvider(stepCtx, withChat),
        },
      } as unknown as StepExecutionContext,
    };
  }

  it('модель вне allowlist → шаг failed c model_forbidden, `.chat` не вызывался', async () => {
    const h = makeHarness();
    const { ctx, chat } = makeCtxForStep(
      makeProject({ allowedModels: [{ provider: 'p-b', model: 'b-model' }] }),
      h.deps,
    );

    const outcome = await createAgentStepExecutor().execute(ctx);

    expect(isStepGateOutcome(outcome)).toBe(false);
    if (isStepGateOutcome(outcome)) return;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('model_forbidden');
    expect(chat).not.toHaveBeenCalled();
  });

  it('разрешённая пара → шаг ok, ровно один LLM-вызов', async () => {
    const h = makeHarness({ resolveModelEnabled: () => true });
    const { ctx, chat } = makeCtxForStep(makeProject(), h.deps);

    const outcome = await createAgentStepExecutor().execute(ctx);

    expect(isStepGateOutcome(outcome)).toBe(false);
    if (isStepGateOutcome(outcome)) return;
    expect(outcome.status).toBe('ok');
    expect(chat).toHaveBeenCalledTimes(1);
  });
});
