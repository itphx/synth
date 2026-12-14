/**
 * ADR-160: политика памяти проекта (`resolveMemoryProvider`).
 *
 * Правила: `project.memory.provider` → `plugins.memory.defaultProvider` →
 * ничего. Имя не проверяется на существование: заданное, но неактивное имя —
 * `missing: true` (UI показывает предупреждение), не ошибка.
 * Сессия без проекта получает тот же дефолт инстанса.
 */
import { describe, expect, it } from 'vitest';
import type { Project } from '@itphx/synth-shared';

import type { PluginActivationHandle } from '../plugins/activation.js';
import { MemoryProviderRegistry } from './providers.js';
import { resolveMemoryProvider } from './policy.js';

/** Реестр активных провайдеров памяти (активации с `provides.memory`). */
function registryOf(names: string[]): MemoryProviderRegistry {
  return new MemoryProviderRegistry({
    listActivations: () => names.map((name) => ({
      plugin: name,
      version: '1.0.0',
      activatedAt: '2026-12-14T00:00:00.000Z',
      provides: { memory: { title: name } },
      disposers: [],
    })) as unknown as PluginActivationHandle[],
  });
}

const project = (provider?: string | null): Pick<Project, 'memory'> =>
  (provider === undefined ? {} : { memory: { provider } });

describe('resolveMemoryProvider (ADR-160: политика проекта)', () => {
  it('проект с провайдером → он, source=project, active', () => {
    const resolution = resolveMemoryProvider({
      project: project('other-memory'),
      defaultProvider: 'synth-memory',
      registry: registryOf(['synth-memory', 'other-memory']),
    });
    expect(resolution).toEqual({
      provider: 'other-memory',
      active: true,
      missing: false,
      source: 'project',
    });
  });

  it('проект без провайдера → инстансный дефолт, source=instance-default', () => {
    const resolution = resolveMemoryProvider({
      project: project(),
      defaultProvider: 'synth-memory',
      registry: registryOf(['synth-memory']),
    });
    expect(resolution).toEqual({
      provider: 'synth-memory',
      active: true,
      missing: false,
      source: 'instance-default',
    });
    // Явный `null` в проекте — тоже «не выбран» → дефолт инстанса.
    expect(
      resolveMemoryProvider({
        project: project(null),
        defaultProvider: 'synth-memory',
        registry: registryOf(['synth-memory']),
      }),
    ).toMatchObject({ provider: 'synth-memory', source: 'instance-default' });
  });

  it('несуществующий провайдер → missing: true, active: false', () => {
    const resolution = resolveMemoryProvider({
      project: project('ghost-memory'),
      defaultProvider: 'synth-memory',
      registry: registryOf(['synth-memory']),
    });
    expect(resolution).toEqual({
      provider: 'ghost-memory',
      active: false,
      missing: true,
      source: 'project',
    });
  });

  it('сессия без проекта → тот же дефолт инстанса', () => {
    const resolution = resolveMemoryProvider({
      project: null,
      defaultProvider: 'synth-memory',
      registry: registryOf(['synth-memory']),
    });
    expect(resolution).toEqual({
      provider: 'synth-memory',
      active: true,
      missing: false,
      source: 'instance-default',
    });
    // Дефолт задан, но провайдера на инстансе нет — missing.
    expect(
      resolveMemoryProvider({
        project: null,
        defaultProvider: 'ghost-memory',
        registry: registryOf([]),
      }),
    ).toEqual({ provider: 'ghost-memory', active: false, missing: true, source: 'instance-default' });
  });

  it('дефолт пуст → провайдера нет (source=none)', () => {
    expect(
      resolveMemoryProvider({
        project: project(),
        defaultProvider: '',
        registry: registryOf(['synth-memory']),
      }),
    ).toEqual({ provider: null, active: false, missing: false, source: 'none' });
    expect(
      resolveMemoryProvider({
        project: null,
        defaultProvider: null,
        registry: registryOf(['synth-memory']),
      }),
    ).toEqual({ provider: null, active: false, missing: false, source: 'none' });
  });

  it('провайдер задан в проекте, но не активен → source=project, missing: true', () => {
    const resolution = resolveMemoryProvider({
      project: project('synth-memory'),
      defaultProvider: 'other-memory',
      registry: registryOf(['other-memory']),
    });
    expect(resolution).toEqual({
      provider: 'synth-memory',
      active: false,
      missing: true,
      source: 'project',
    });
  });
});
