/**
 * Тесты нормализации настроек плагина памяти (ADR-160: `agentMemory`, `tags`).
 *
 * Правило: невалидное значение → дефолт (ход не падает); числа вне диапазона
 * приводятся к границам (`agentFactsLimit` 0..20, `tags.max` 0..8).
 */
import { describe, expect, it } from 'vitest';

import { resolveMemorySettings } from './settings.js';

describe('настройки плагина памяти: agentMemory и tags', () => {
  it('дефолты при пустом объекте настроек', () => {
    const settings = resolveMemorySettings({});
    expect(settings.agentMemory).toEqual({
      enabled: true,
      defaultAudience: 'agent',
      agentFactsLimit: 3,
      allowInstanceWrite: true,
    });
    expect(settings.tags).toEqual({ enabled: true, max: 8 });
  });

  it('валидные значения применяются', () => {
    const settings = resolveMemorySettings({
      agentMemory: {
        enabled: false,
        defaultAudience: 'shared',
        agentFactsLimit: 5,
        allowInstanceWrite: false,
      },
      tags: { enabled: false, max: 4 },
    });
    expect(settings.agentMemory).toEqual({
      enabled: false,
      defaultAudience: 'shared',
      agentFactsLimit: 5,
      allowInstanceWrite: false,
    });
    expect(settings.tags).toEqual({ enabled: false, max: 4 });
  });

  it('невалидная аудитория → дефолт agent; не-boolean → дефолты', () => {
    const settings = resolveMemorySettings({
      agentMemory: {
        enabled: 'да',
        defaultAudience: 'all',
        allowInstanceWrite: 0,
      },
      tags: { enabled: null },
    });
    expect(settings.agentMemory.enabled).toBe(true);
    expect(settings.agentMemory.defaultAudience).toBe('agent');
    expect(settings.agentMemory.allowInstanceWrite).toBe(true);
    expect(settings.tags.enabled).toBe(true);
  });

  it('числовые диапазоны: agentFactsLimit 0..20, tags.max 0..8', () => {
    const high = resolveMemorySettings({
      agentMemory: { agentFactsLimit: 100 },
      tags: { max: 99 },
    });
    expect(high.agentMemory.agentFactsLimit).toBe(20);
    expect(high.tags.max).toBe(8);

    const low = resolveMemorySettings({
      agentMemory: { agentFactsLimit: -5 },
      tags: { max: -1 },
    });
    expect(low.agentMemory.agentFactsLimit).toBe(0);
    expect(low.tags.max).toBe(0);

    const bad = resolveMemorySettings({
      agentMemory: { agentFactsLimit: 'три' },
      tags: { max: null },
    });
    expect(bad.agentMemory.agentFactsLimit).toBe(3);
    expect(bad.tags.max).toBe(8);
  });

  it('не-объектные значения agentMemory/tags → дефолты', () => {
    const settings = resolveMemorySettings({ agentMemory: 'agent', tags: [] });
    expect(settings.agentMemory.enabled).toBe(true);
    expect(settings.agentMemory.defaultAudience).toBe('agent');
    expect(settings.agentMemory.agentFactsLimit).toBe(3);
    expect(settings.tags).toEqual({ enabled: true, max: 8 });
  });
});
