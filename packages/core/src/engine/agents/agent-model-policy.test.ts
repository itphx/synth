/**
 * Политика применения фиксированной модели агента к настройкам сессии
 * (`engine/agents/agent-model-policy.ts`).
 *
 * Проверяются чистые функции: фиксация пары агента, сохранение прежней
 * пользовательской пары, возврат при переключении на агента без фиксированной
 * модели, сохранение `modelGroup`, сохранение объявленных половин при отказе
 * резолва и PATCH-семантика (`applySessionSettingsPatch`).
 */
import { describe, it, expect } from 'vitest';
import {
  applyAgentModelPolicy,
  applySessionSettingsPatch,
  assignAgentModelSettings,
  resolveAgentDefinitionForRole,
  sameAgentModelFields,
  type AgentModelFields,
} from './agent-model-policy.js';
import type { AgentModelPairResolution } from '../orchestrator/routing.js';

interface Settings extends AgentModelFields {
  agentRole?: string;
  modelGroup?: string;
  temperature?: number;
}

function settings(overrides: Partial<Settings> = {}): Settings {
  return { ...overrides };
}

/** Резолвер, который достраивает половину пары (или отказывает). */
function resolver(
  fn: (pair: { provider?: string; model?: string }) => AgentModelPairResolution,
) {
  return fn;
}

describe('resolveAgentDefinitionForRole', () => {
  const registry = {
    get: (id: string) => {
      if (id === 'fixer') return { provider: 'p1', model: 'm1' };
      if (id === 'leader') return { model: 'm2' };
      if (id === 'assistant') return { provider: 'p0' };
      return undefined;
    },
  };

  it('находит агента по id', () => {
    expect(resolveAgentDefinitionForRole(registry, 'fixer')).toEqual({ provider: 'p1', model: 'm1' });
  });

  it('находит агента по алиасу прежней роли (pm → leader)', () => {
    expect(resolveAgentDefinitionForRole(registry, 'pm')).toEqual({ model: 'm2' });
  });

  it('fallbackDefault → агент по умолчанию (assistant)', () => {
    expect(resolveAgentDefinitionForRole(registry, 'ghost', { fallbackDefault: true }))
      .toEqual({ provider: 'p0' });
  });

  it('без fallbackDefault неизвестная роль → undefined', () => {
    expect(resolveAgentDefinitionForRole(registry, 'ghost')).toBeUndefined();
  });

  it('нет реестра/роли → undefined', () => {
    expect(resolveAgentDefinitionForRole(null, 'fixer')).toBeUndefined();
    expect(resolveAgentDefinitionForRole(registry, undefined)).toBeUndefined();
  });
});

describe('applyAgentModelPolicy', () => {
  it('фиксирует пару агента и сохраняет прежнюю пользовательскую пару', () => {
    const result = applyAgentModelPolicy({
      current: settings({ provider: 'user-p', model: 'user-m', modelGroup: 'g1' }),
      agent: { provider: 'agent-p', model: 'agent-m' },
    });
    expect(result.settings.provider).toBe('agent-p');
    expect(result.settings.model).toBe('agent-m');
    expect(result.settings.modelSource).toBe('agent');
    expect(result.settings.modelBeforeAgent).toEqual({ provider: 'user-p', model: 'user-m' });
    // modelGroup не трогается.
    expect(result.settings.modelGroup).toBe('g1');
    expect(result.changed).toBe(true);
  });

  it('пустая пользовательская пара → modelBeforeAgent не создаётся', () => {
    const result = applyAgentModelPolicy({
      current: settings({}),
      agent: { provider: 'agent-p', model: 'agent-m' },
    });
    expect(result.settings.provider).toBe('agent-p');
    expect(result.settings.model).toBe('agent-m');
    expect(result.settings.modelSource).toBe('agent');
    expect(result.settings.modelBeforeAgent).toBeUndefined();
  });

  it('переключение fixed→fixed сохраняет исходную пользовательскую пару', () => {
    const first = applyAgentModelPolicy({
      current: settings({ provider: 'user-p', model: 'user-m' }),
      agent: { provider: 'agent-p1', model: 'agent-m1' },
    });
    const second = applyAgentModelPolicy({
      current: first.settings,
      agent: { provider: 'agent-p2', model: 'agent-m2' },
    });
    expect(second.settings.provider).toBe('agent-p2');
    expect(second.settings.model).toBe('agent-m2');
    expect(second.settings.modelSource).toBe('agent');
    expect(second.settings.modelBeforeAgent).toEqual({ provider: 'user-p', model: 'user-m' });
  });

  it('fixed→no-fixed возвращает прежнюю пользовательскую пару', () => {
    const fixed = applyAgentModelPolicy({
      current: settings({ provider: 'user-p', model: 'user-m', modelGroup: 'g1' }),
      agent: { provider: 'agent-p', model: 'agent-m' },
    });
    const restored = applyAgentModelPolicy({
      current: fixed.settings,
      agent: {},
    });
    expect(restored.settings.provider).toBe('user-p');
    expect(restored.settings.model).toBe('user-m');
    expect(restored.settings.modelSource).toBe('user');
    expect(restored.settings.modelBeforeAgent).toBeUndefined();
    expect(restored.settings.modelGroup).toBe('g1');
  });

  it('no-fixed→fixed фиксирует пару и сохраняет пользовательскую', () => {
    const result = applyAgentModelPolicy({
      current: settings({ provider: 'user-p', model: 'user-m', modelSource: 'user' }),
      agent: { model: 'agent-m' },
    });
    // Объявлена только модель — провайдер не объявлен (без резолвера не
    // достраивается), прежняя пара сохранена в modelBeforeAgent.
    expect(result.settings.provider).toBeUndefined();
    expect(result.settings.model).toBe('agent-m');
    expect(result.settings.modelSource).toBe('agent');
    expect(result.settings.modelBeforeAgent).toEqual({ provider: 'user-p', model: 'user-m' });
  });

  it('агент без пары и modelSource !== agent → устаревший modelBeforeAgent удаляется, пара не трогается', () => {
    const result = applyAgentModelPolicy({
      current: settings({
        provider: 'user-p',
        model: 'user-m',
        modelSource: 'user',
        modelBeforeAgent: { provider: 'old-p', model: 'old-m' },
      }),
      agent: {},
    });
    expect(result.settings.provider).toBe('user-p');
    expect(result.settings.model).toBe('user-m');
    expect(result.settings.modelSource).toBe('user');
    expect(result.settings.modelBeforeAgent).toBeUndefined();
  });

  it('отказ резолва сохраняет объявленные половины и маркер agent', () => {
    const result = applyAgentModelPolicy({
      current: settings({ provider: 'user-p', model: 'user-m' }),
      agent: { model: 'ghost-model' },
      resolvePair: resolver(() => ({ failure: { code: 'agent_model_unknown', model: 'ghost-model' } })),
    });
    // Объявлена только модель — провайдер не объявлен (объявленные половины).
    expect(result.settings.provider).toBeUndefined();
    expect(result.settings.model).toBe('ghost-model');
    expect(result.settings.modelSource).toBe('agent');
    expect(result.settings.modelBeforeAgent).toEqual({ provider: 'user-p', model: 'user-m' });
  });

  it('резолвер достраивает половину пары', () => {
    const result = applyAgentModelPolicy({
      current: settings({}),
      agent: { provider: 'agent-p' },
      resolvePair: resolver((pair) => ({ provider: pair.provider, model: 'default-of-provider' })),
    });
    expect(result.settings.provider).toBe('agent-p');
    expect(result.settings.model).toBe('default-of-provider');
    expect(result.settings.modelSource).toBe('agent');
  });

  it('идемпотентность: повторное применение не меняет настройки', () => {
    const first = applyAgentModelPolicy({
      current: settings({ provider: 'user-p', model: 'user-m' }),
      agent: { provider: 'agent-p', model: 'agent-m' },
    });
    const second = applyAgentModelPolicy({
      current: first.settings,
      agent: { provider: 'agent-p', model: 'agent-m' },
    });
    expect(second.changed).toBe(false);
    expect(second.settings).toEqual(first.settings);
  });
});

describe('applySessionSettingsPatch', () => {
  const registry = {
    get: (id: string) => {
      if (id === 'fixed') return { provider: 'agent-p', model: 'agent-m' };
      if (id === 'plain') return {};
      return undefined;
    },
  };

  it('смена provider/model при фиксированном агенте игнорируется', () => {
    const current = settings({
      agentRole: 'fixed',
      provider: 'agent-p',
      model: 'agent-m',
      modelSource: 'agent',
      modelBeforeAgent: { provider: 'user-p', model: 'user-m' },
    });
    const result = applySessionSettingsPatch({
      current,
      incoming: { provider: 'other-p', model: 'other-m' },
      agentRegistry: registry,
    });
    expect(result.settings.provider).toBe('agent-p');
    expect(result.settings.model).toBe('agent-m');
    expect(result.settings.modelSource).toBe('agent');
    expect(result.settings.modelBeforeAgent).toEqual({ provider: 'user-p', model: 'user-m' });
    expect(result.pairChanged).toBe(false);
  });

  it('смена агента на фиксированного применяет пару и сохраняет прежнюю пользовательскую', () => {
    const current = settings({
      agentRole: 'plain',
      provider: 'user-p',
      model: 'user-m',
      modelSource: 'user',
    });
    const result = applySessionSettingsPatch({
      current,
      incoming: { agentRole: 'fixed' },
      agentRegistry: registry,
    });
    expect(result.settings.agentRole).toBe('fixed');
    expect(result.settings.provider).toBe('agent-p');
    expect(result.settings.model).toBe('agent-m');
    expect(result.settings.modelSource).toBe('agent');
    expect(result.settings.modelBeforeAgent).toEqual({ provider: 'user-p', model: 'user-m' });
    expect(result.agentChanged).toBe(true);
    expect(result.pairChanged).toBe(true);
  });

  it('смена на нефиксированного возвращает прежнюю пользовательскую пару', () => {
    const current = settings({
      agentRole: 'fixed',
      provider: 'agent-p',
      model: 'agent-m',
      modelSource: 'agent',
      modelBeforeAgent: { provider: 'user-p', model: 'user-m' },
    });
    const result = applySessionSettingsPatch({
      current,
      incoming: { agentRole: 'plain' },
      agentRegistry: registry,
    });
    expect(result.settings.agentRole).toBe('plain');
    expect(result.settings.provider).toBe('user-p');
    expect(result.settings.model).toBe('user-m');
    expect(result.settings.modelSource).toBe('user');
    expect(result.settings.modelBeforeAgent).toBeUndefined();
    expect(result.agentChanged).toBe(true);
  });

  it('явная смена пары пользователем при нефиксированном агенте ставит modelSource=user', () => {
    const current = settings({
      agentRole: 'plain',
      provider: 'user-p',
      model: 'user-m',
      modelSource: 'user',
      modelBeforeAgent: { provider: 'old-p', model: 'old-m' },
    });
    const result = applySessionSettingsPatch({
      current,
      incoming: { provider: 'new-p', model: 'new-m' },
      agentRegistry: registry,
    });
    expect(result.settings.provider).toBe('new-p');
    expect(result.settings.model).toBe('new-m');
    expect(result.settings.modelSource).toBe('user');
    expect(result.settings.modelBeforeAgent).toBeUndefined();
    expect(result.pairChanged).toBe(true);
  });

  it('смена пары при modelSource=agent и нефиксированном агенте: входящая пара — выбор пользователя', () => {
    const current = settings({
      agentRole: 'plain',
      provider: 'agent-p',
      model: 'agent-m',
      modelSource: 'agent',
      modelBeforeAgent: { provider: 'user-p', model: 'user-m' },
    });
    const result = applySessionSettingsPatch({
      current,
      incoming: { provider: 'new-p', model: 'new-m' },
      agentRegistry: registry,
    });
    expect(result.settings.provider).toBe('new-p');
    expect(result.settings.model).toBe('new-m');
    expect(result.settings.modelSource).toBe('user');
    expect(result.settings.modelBeforeAgent).toBeUndefined();
  });

  it('игнорирует server-managed modelSource/modelBeforeAgent из входящего PATCH', () => {
    const current = settings({
      agentRole: 'plain',
      provider: 'user-p',
      model: 'user-m',
      modelSource: 'user',
    });
    const result = applySessionSettingsPatch({
      current,
      incoming: {
        modelSource: 'agent',
        modelBeforeAgent: { provider: 'evil-p', model: 'evil-m' },
      },
      agentRegistry: registry,
    });
    expect(result.settings.modelSource).toBe('user');
    expect(result.settings.modelBeforeAgent).toBeUndefined();
    expect(result.settings.provider).toBe('user-p');
    expect(result.settings.model).toBe('user-m');
  });

  it('modelGroup сохраняется при смене агента', () => {
    const current = settings({
      agentRole: 'plain',
      provider: 'user-p',
      model: 'user-m',
      modelGroup: 'g1',
    });
    const result = applySessionSettingsPatch({
      current,
      incoming: { agentRole: 'fixed' },
      agentRegistry: registry,
    });
    expect(result.settings.modelGroup).toBe('g1');
  });
});

describe('assignAgentModelSettings / sameAgentModelFields', () => {
  it('копирует поля и удаляет отсутствующие', () => {
    const target: AgentModelFields = {
      provider: 'old-p',
      model: 'old-m',
      modelSource: 'agent',
      modelBeforeAgent: { provider: 'x', model: 'y' },
    };
    assignAgentModelSettings(target, { provider: 'new-p', model: 'new-m', modelSource: 'user' });
    expect(target).toEqual({ provider: 'new-p', model: 'new-m', modelSource: 'user' });
    expect(target).not.toHaveProperty('modelBeforeAgent');
  });

  it('сравнение полей', () => {
    expect(sameAgentModelFields({ provider: 'p', model: 'm' }, { provider: 'p', model: 'm' })).toBe(true);
    expect(sameAgentModelFields({ provider: 'p', model: 'm' }, { provider: 'p', model: 'm2' })).toBe(false);
    expect(sameAgentModelFields(
      { provider: 'p', model: 'm', modelSource: 'agent' },
      { provider: 'p', model: 'm', modelSource: 'user' },
    )).toBe(false);
    expect(sameAgentModelFields(
      { modelBeforeAgent: { provider: 'a', model: 'b' } },
      { modelBeforeAgent: { provider: 'a', model: 'b' } },
    )).toBe(true);
  });
});
