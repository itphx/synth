/**
 * ADR-160: реестр провайдеров памяти (`MemoryProviderRegistry`).
 *
 * Ключевые свойства: провайдером считается **только** активный плагин с явной
 * декларацией `provides.memory` (не наличие тула с capability `memory`);
 * деактивированный плагин (нет в `listActivations()`) не виден; метаданные
 * манифеста и активации прокидываются в `MemoryProviderInfo`.
 */
import { describe, expect, it } from 'vitest';
import type { PackProvides } from '@itphx/synth-shared';

import type { PluginActivationHandle } from '../plugins/activation.js';
import { MemoryProviderRegistry, type MemoryProviderSource } from './providers.js';

/** Хэндл активации плагина (только поля, нужные реестру). */
function handle(
  plugin: string,
  over: Partial<PluginActivationHandle> = {},
): PluginActivationHandle {
  return {
    plugin,
    version: '1.0.0',
    activatedAt: '2026-12-14T10:00:00.000Z',
    disposers: [],
    ...over,
  };
}

/** Источник активаций с изменяемым списком (имитация `PluginHost`). */
function sourceOf(activations: PluginActivationHandle[]): MemoryProviderSource & {
  activations: PluginActivationHandle[];
} {
  return {
    activations,
    listActivations: () => [...activations],
  };
}

/** Вклады с объявленным `provides.memory`. */
function memoryProvides(over: Partial<PackProvides['memory']> = {}): PackProvides {
  // `PackProvides` содержит индексируемое passthrough-поле — приводим точечно.
  return {
    memory: {
      title: 'Память Synth',
      description: 'Факты с provenance, гибридный recall',
      capabilities: ['search', 'write'],
      ...over,
    },
  } as unknown as PackProvides;
}

describe('MemoryProviderRegistry: провайдеры памяти (ADR-160)', () => {
  it('активный плагин с provides.memory виден в реестре', () => {
    const source = sourceOf([
      handle('synth-memory', { provides: memoryProvides(), trustLevel: 'trusted' }),
    ]);
    const registry = new MemoryProviderRegistry(source);

    expect(registry.list().map((provider) => provider.name)).toEqual(['synth-memory']);
    expect(registry.names()).toEqual(['synth-memory']);
    expect(registry.isProvider('synth-memory')).toBe(true);
    expect(registry.get('synth-memory')?.name).toBe('synth-memory');
    expect(registry.get('other-plugin')).toBeUndefined();
    expect(registry.isProvider('other-plugin')).toBe(false);
  });

  it('плагин без provides.memory — не провайдер (даже с тулом capability memory)', () => {
    const source = sourceOf([
      // Тулы с capability `memory` видны только в `provides.tools[]` манифеста
      // — этого недостаточно: нужна явная декларация `provides.memory`.
      handle('memory-extra', {
        provides: {
          tools: ['memory_search', 'memory_write'],
        } as unknown as PackProvides,
      }),
      handle('plain-plugin', { provides: {} as PackProvides }),
      handle('no-provides-plugin'),
    ]);
    const registry = new MemoryProviderRegistry(source);

    expect(registry.list()).toEqual([]);
    expect(registry.names()).toEqual([]);
    expect(registry.isProvider('memory-extra')).toBe(false);
    expect(registry.isProvider('plain-plugin')).toBe(false);
    expect(registry.isProvider('no-provides-plugin')).toBe(false);
  });

  it('деактивированный плагин (нет в listActivations) не виден', () => {
    const source = sourceOf([
      handle('synth-memory', { provides: memoryProvides() }),
    ]);
    const registry = new MemoryProviderRegistry(source);
    expect(registry.isProvider('synth-memory')).toBe(true);

    // Деактивация: плагин исчез из реестра активаций хоста.
    source.activations.splice(0, source.activations.length);
    expect(registry.list()).toEqual([]);
    expect(registry.isProvider('synth-memory')).toBe(false);
    expect(registry.get('synth-memory')).toBeUndefined();
  });

  it('прокидывает метаданные: title/description/capabilities/version/trustLevel', () => {
    const source = sourceOf([
      handle('synth-memory', {
        version: '2.3.1',
        trustLevel: 'builtin',
        provides: memoryProvides({
          title: 'Память Synth',
          description: 'Описание провайдера',
          capabilities: ['search', 'write', 'forget'],
        }),
      }),
    ]);
    const registry = new MemoryProviderRegistry(source);

    expect(registry.get('synth-memory')).toEqual({
      name: 'synth-memory',
      title: 'Память Synth',
      description: 'Описание провайдера',
      capabilities: ['search', 'write', 'forget'],
      version: '2.3.1',
      trustLevel: 'builtin',
    });
  });

  it('capabilities необязательны: без декларации — пустой список', () => {
    const source = sourceOf([
      handle('synth-memory', { provides: { memory: { title: 'Память' } } as unknown as PackProvides }),
    ]);
    const registry = new MemoryProviderRegistry(source);

    const info = registry.get('synth-memory');
    expect(info?.capabilities).toEqual([]);
    expect(info?.title).toBe('Память');
    expect(info?.description).toBeUndefined();
    expect(info?.trustLevel).toBeUndefined();
  });

  it('детерминированный порядок — по имени плагина', () => {
    const source = sourceOf([
      handle('zeta-memory', { provides: memoryProvides() }),
      handle('alpha-memory', { provides: memoryProvides() }),
      handle('plain-plugin', { provides: {} as PackProvides }),
      handle('mid-memory', { provides: memoryProvides() }),
    ]);
    const registry = new MemoryProviderRegistry(source);

    expect(registry.names()).toEqual(['alpha-memory', 'mid-memory', 'zeta-memory']);
    expect(registry.list().map((provider) => provider.name)).toEqual([
      'alpha-memory',
      'mid-memory',
      'zeta-memory',
    ]);
  });
});
