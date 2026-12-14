/**
 * Тесты модуля тегов (ADR-160: `src/tags.ts`).
 *
 * Проверяются: нормализация (trim/lowercase), формат `[a-z0-9][a-z0-9._-]*`,
 * длина ≤ 32, дедупликация с сохранением порядка, лимит, boost тегов в recall.
 */
import { describe, expect, it } from 'vitest';

import { boostedScore, isValidTag, normalizeTags, TAG_BOOST, tagBoost } from './tags.js';

describe('нормализация тегов', () => {
  it('trim и нижний регистр, порядок сохраняется, дубликаты схлопываются', () => {
    const result = normalizeTags(['  Fleet ', 'DEPLOY', 'fleet', 'deploy.v2', 'a_b-c']);
    expect(result.tags).toEqual(['fleet', 'deploy', 'deploy.v2', 'a_b-c']);
    expect(result.invalid).toEqual([]);
  });

  it('невалидные значения попадают в invalid (кириллица, пробелы, пустая строка, длина > 32)', () => {
    const tooLong = 'a'.repeat(33);
    const result = normalizeTags(['ok', 'Плохой', 'плохой', '', '-bad', 'a b', tooLong]);
    expect(result.tags).toEqual(['ok']);
    expect(result.invalid).toEqual(['Плохой', 'плохой', '', '-bad', 'a b', tooLong]);
  });

  it('формат тега и длина проверяются isValidTag', () => {
    expect(isValidTag('fleet')).toBe(true);
    expect(isValidTag('deploy.v2-rc_1')).toBe(true);
    expect(isValidTag('a'.repeat(32))).toBe(true);
    expect(isValidTag('a'.repeat(33))).toBe(false);
    expect(isValidTag('')).toBe(false);
    expect(isValidTag('Fleet')).toBe(false);
    expect(isValidTag('_fleet')).toBe(false);
  });

  it('лимит max: лишние валидные теги → invalid', () => {
    const result = normalizeTags(['a', 'b', 'c'], 2);
    expect(result.tags).toEqual(['a', 'b']);
    expect(result.invalid).toEqual(['c']);

    const zero = normalizeTags(['a', 'b'], 0);
    expect(zero.tags).toEqual([]);
    expect(zero.invalid).toEqual(['a', 'b']);
  });

  it('пустой/отсутствующий вход → пустой результат', () => {
    expect(normalizeTags(undefined)).toEqual({ tags: [], invalid: [] });
    expect(normalizeTags([])).toEqual({ tags: [], invalid: [] });
  });
});

describe('boost тегов для recall', () => {
  it('совпал тег с токеном запроса → TAG_BOOST, иначе 0', () => {
    expect(tagBoost(['fleet'], 'как идёт деплой fleet')).toBe(TAG_BOOST);
    expect(tagBoost(['fleet'], 'как идёт деплой')).toBe(0);
    expect(tagBoost(undefined, 'деплой')).toBe(0);
    expect(tagBoost([], 'деплой')).toBe(0);
  });

  it('составной тег совпадает по сегментам (deploy-fleet ↔ fleet)', () => {
    expect(tagBoost(['deploy-fleet'], 'как идёт fleet')).toBe(TAG_BOOST);
    expect(tagBoost(['deploy.fleet'], 'деплой fleet')).toBe(TAG_BOOST);
    expect(tagBoost(['deploy'], 'деплой')).toBe(0);
  });

  it('итоговый балл = min(1, score + boost)', () => {
    expect(boostedScore(0.5, ['fleet'], 'деплой fleet')).toBeCloseTo(0.7, 5);
    expect(boostedScore(0.9, ['fleet'], 'деплой fleet')).toBe(1);
    expect(boostedScore(0.5, undefined, 'деплой fleet')).toBe(0.5);
  });
});
