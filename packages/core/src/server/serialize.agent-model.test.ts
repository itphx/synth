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
import { describe, it, expect, afterEach } from 'vitest';
import { nowISO, type Session } from '@itphx/synth-shared';
import {
  serializeSession,
  setAgentModelResolver,
  getAgentModelResolver,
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
