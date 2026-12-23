/**
 * DTO сессии: поле `agent_model` — какая модель задана **агентом** сессии.
 *
 * Зачем поле: пара агента авторитетна (движок перекрывает ею настройки сессии,
 * роутер и балансир), поэтому композер показывает именно её и отключает
 * селектор модели. Правило достройки половины пары одно — движковое
 * (`resolveAgentModelPair`), в DTO оно приходит через модульный резолвер
 * (`setAgentModelResolver`), потому что `session.updated` публикуется из мест
 * без доступа к сторам провайдеров/моделей.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { nowISO, type Session } from '@itphx/synth-shared';
import {
  serializeSession,
  setAgentModelResolver,
  getAgentModelResolver,
  setSerializeAgentRegistry,
  getSerializeAgentRegistry,
  type SerializeAgentRegistry,
} from './serialize.js';

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    sessionOrigin: 'user',
    messages: [],
    pendingMessages: [],
    status: {},
    settings: {} as Session['settings'],
    checkpoints: [],
    stickyNotes: [],
    references: [],
    summarizationPending: false,
    canSummarize: false,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    createdAt: nowISO(),
    updatedAt: nowISO(),
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    ...overrides,
  } as Session;
}

/** Реестр с одним агентом: `agentRole` сессии указывает на него. */
function registry(agent: { provider?: string; model?: string }): SerializeAgentRegistry {
  return { get: (id: string) => (id === 'fixer' ? agent : undefined) };
}

function dto(agent: { provider?: string; model?: string } | null): Record<string, unknown> {
  const s = session({ settings: { agentRole: 'fixer' } as Session['settings'] });
  return serializeSession(s, {
    includeMessages: false,
    ...(agent ? { agentRegistry: registry(agent) } : {}),
  }) as Record<string, unknown>;
}

afterEach(() => {
  setAgentModelResolver(undefined);
  setSerializeAgentRegistry(undefined);
});

describe('serializeSession — agent_model', () => {
  it('реестра нет → null (агент неизвестен, композер работает как прежде)', () => {
    expect(dto(null).agent_model).toBeNull();
  });

  it('агент не задаёт пару → null', () => {
    expect(dto({}).agent_model).toBeNull();
    expect(dto({ provider: '  ', model: '' }).agent_model).toBeNull();
  });

  it('обе половины заданы → пара как есть, без отказа', () => {
    setAgentModelResolver(() => ({ provider: 'deepseek', model: 'deepseek-v4-pro' }));
    expect(dto({ provider: 'deepseek', model: 'deepseek-v4-pro' }).agent_model).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      failure: null,
    });
  });

  it('только provider → модель достраивается резолвером (defaultModel провайдера)', () => {
    setAgentModelResolver((agent) => ({ provider: agent.provider, model: 'default-of-provider' }));
    expect(dto({ provider: 'ollama' }).agent_model).toEqual({
      provider: 'ollama',
      model: 'default-of-provider',
      failure: null,
    });
  });

  it('только model → провайдер достраивается резолвером (единственное совпадение)', () => {
    setAgentModelResolver((agent) => ({ provider: 'sber', model: agent.model }));
    expect(dto({ model: 'GigaChat-2-Max' }).agent_model).toEqual({
      provider: 'sber',
      model: 'GigaChat-2-Max',
      failure: null,
    });
  });

  it('пара не разрешается → объявленное + код отказа (ход завершится ошибкой)', () => {
    setAgentModelResolver(() => ({ failure: { code: 'agent_model_unknown' } }));
    expect(dto({ model: 'no-such-model' }).agent_model).toEqual({
      provider: null,
      model: 'no-such-model',
      failure: 'agent_model_unknown',
    });
  });

  it('резолвер не задан (boot не подключил) → объявленные половины, без отказа', () => {
    expect(getAgentModelResolver()).toBeUndefined();
    expect(dto({ provider: 'deepseek' }).agent_model).toEqual({
      provider: 'deepseek',
      model: null,
      failure: null,
    });
  });

  it('резолвер вернул пустые половины → null, а не пустые строки', () => {
    setAgentModelResolver(() => ({ provider: '  ', model: '' }));
    expect(dto({ provider: 'deepseek' }).agent_model).toEqual({
      provider: null,
      model: null,
      failure: null,
    });
  });
});

describe('serializeSession — глобальный fallback реестра агентов', () => {
  it('без opts.agentRegistry используется setSerializeAgentRegistry и отдаёт agent_model', () => {
    setSerializeAgentRegistry(registry({ provider: 'agent-p', model: 'agent-m' }));
    expect(getSerializeAgentRegistry()).toBeDefined();
    const s = session({ settings: { agentRole: 'fixer' } as Session['settings'] });
    const dto = serializeSession(s, { includeMessages: false }) as Record<string, unknown>;
    expect(dto.agent_model).toEqual({ provider: 'agent-p', model: 'agent-m', failure: null });
  });

  it('opts.agentRegistry приоритетнее глобального', () => {
    setSerializeAgentRegistry(registry({ provider: 'global-p', model: 'global-m' }));
    const s = session({ settings: { agentRole: 'fixer' } as Session['settings'] });
    const dto = serializeSession(s, {
      includeMessages: false,
      agentRegistry: registry({ provider: 'local-p', model: 'local-m' }),
    }) as Record<string, unknown>;
    expect(dto.agent_model).toEqual({ provider: 'local-p', model: 'local-m', failure: null });
  });

  it('алиас роли и fallback на агента по умолчанию (assistant)', () => {
    const reg: SerializeAgentRegistry = {
      get: (id: string) => {
        if (id === 'leader') return { provider: 'lead-p', model: 'lead-m' };
        if (id === 'assistant') return { provider: 'assistant-p', model: 'assistant-m' };
        return undefined;
      },
    };
    setSerializeAgentRegistry(reg);
    // Алиас прежней роли pm → leader.
    const aliasDto = serializeSession(
      session({ settings: { agentRole: 'pm' } as Session['settings'] }),
      { includeMessages: false },
    ) as Record<string, unknown>;
    expect(aliasDto.agent_model).toEqual({ provider: 'lead-p', model: 'lead-m', failure: null });
    // Неизвестная роль → агент по умолчанию.
    const fallbackDto = serializeSession(
      session({ settings: { agentRole: 'ghost' } as Session['settings'] }),
      { includeMessages: false },
    ) as Record<string, unknown>;
    expect(fallbackDto.agent_model).toEqual({ provider: 'assistant-p', model: 'assistant-m', failure: null });
  });
});

describe('serializeSession — context_usage по модели агента', () => {
  it('окно считается по модели агента, а не по settings.model', () => {
    setSerializeAgentRegistry(registry({ provider: 'agent-p', model: 'agent-m' }));
    const getContextWindow = vi.fn((modelId?: string) => (modelId === 'agent-m' ? 200_000 : 1_000_000));
    const optimizer = {
      estimatePromptTokens: vi.fn(() => 1000),
      getContextWindow,
    };
    const s = session({
      settings: { agentRole: 'fixer', provider: 'user-p', model: 'user-m' } as Session['settings'],
    });
    const dto = serializeSession(s, { includeMessages: false, contextOptimizer: optimizer }) as Record<string, unknown>;
    expect(dto.context_usage).toEqual({ tokens: 1000, limit: 200_000, estimated: false });
    expect(getContextWindow).toHaveBeenCalledWith('agent-m');
  });

  it('агент без пары → окно по settings.model (прежнее поведение)', () => {
    setSerializeAgentRegistry(registry({}));
    const getContextWindow = vi.fn((modelId?: string) => (modelId === 'user-m' ? 1_000_000 : 0));
    const optimizer = {
      estimatePromptTokens: vi.fn(() => 1000),
      getContextWindow,
    };
    const s = session({
      settings: { agentRole: 'fixer', provider: 'user-p', model: 'user-m' } as Session['settings'],
    });
    const dto = serializeSession(s, { includeMessages: false, contextOptimizer: optimizer }) as Record<string, unknown>;
    expect(dto.context_usage).toEqual({ tokens: 1000, limit: 1_000_000, estimated: false });
    expect(getContextWindow).toHaveBeenCalledWith('user-m');
  });
});
