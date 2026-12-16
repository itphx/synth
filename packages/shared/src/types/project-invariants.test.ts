import { describe, it, expect } from 'vitest';
import {
  LEGACY_PROJECT_INVARIANT_ID,
  normalizeProjectInvariants,
  renderProjectInvariants,
  PROJECT_INVARIANTS_MAX,
  MARKDOWN_LIMITS,
} from './project.js';

describe('Project invariants helpers', () => {
  it('лимиты: элемент 8 КиБ, максимум 200 элементов', () => {
    expect(MARKDOWN_LIMITS.invariantItem).toBe(8 * 1024);
    expect(MARKDOWN_LIMITS.invariants).toBe(64 * 1024);
    expect(PROJECT_INVARIANTS_MAX).toBe(200);
  });

  it('normalizeProjectInvariants: список есть — возвращается как есть', () => {
    const list = [{ id: 'i1', text: 'Правило' }];
    expect(normalizeProjectInvariants({
      invariants: 'устаревшая строка',
      invariantsList: list,
    })).toBe(list);
  });

  it('normalizeProjectInvariants: legacy-текст → один элемент legacy с метой', () => {
    const items = normalizeProjectInvariants({
      invariants: 'старое',
      invariantsMeta: { createdBy: 'alice', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    expect(items).toEqual([{
      id: LEGACY_PROJECT_INVARIANT_ID,
      text: 'старое',
      createdBy: 'alice',
      createdAt: '2026-01-01T00:00:00.000Z',
    }]);
  });

  it('normalizeProjectInvariants: пустой/пробельный legacy-текст → []', () => {
    expect(normalizeProjectInvariants({ invariants: '' })).toEqual([]);
    expect(normalizeProjectInvariants({ invariants: '   \n ' })).toEqual([]);
  });

  it('renderProjectInvariants: обрезка, пропуск пустых, склейка через пустую строку', () => {
    expect(renderProjectInvariants([
      { id: 'a', text: ' Первое ' },
      { id: 'b', text: '   ' },
      { id: 'c', text: 'Второе' },
    ])).toBe('Первое\n\nВторое');
    expect(renderProjectInvariants([])).toBe('');
  });
});
