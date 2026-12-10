import { describe, it, expect } from 'vitest';
import { normalizeAgentModes, normalizeAgentModel } from './normalize.js';

describe('normalizeAgentModes', () => {
  it('undefined → ["primary"]', () => {
    expect(normalizeAgentModes(undefined)).toEqual(['primary']);
    expect(normalizeAgentModes(null)).toEqual(['primary']);
  });

  it('валидная строка → массив из одного класса', () => {
    expect(normalizeAgentModes('primary')).toEqual(['primary']);
    expect(normalizeAgentModes('subagent')).toEqual(['subagent']);
    expect(normalizeAgentModes('system')).toEqual(['system']);
  });

  it("'all' (старые данные) → ['primary','subagent']", () => {
    expect(normalizeAgentModes('all')).toEqual(['primary', 'subagent']);
  });

  it('массив → те же уникальные валидные значения', () => {
    expect(normalizeAgentModes(['primary', 'subagent'])).toEqual(['primary', 'subagent']);
    expect(normalizeAgentModes(['system', 'subagent', 'primary'])).toEqual(['system', 'subagent', 'primary']);
  });

  it('дедупликация повторяющихся значений', () => {
    expect(normalizeAgentModes(['primary', 'primary'])).toEqual(['primary']);
    expect(normalizeAgentModes(['subagent', 'primary', 'subagent'])).toEqual(['subagent', 'primary']);
  });

  it('невалидная строка → ["primary"]', () => {
    expect(normalizeAgentModes('foo')).toEqual(['primary']);
  });

  it('невалидные значения в массиве отбрасываются', () => {
    expect(normalizeAgentModes(['foo', 'primary'])).toEqual(['primary']);
  });

  it('пустой массив → ["primary"]', () => {
    expect(normalizeAgentModes([])).toEqual(['primary']);
  });

  it("'all' внутри массива раскрывается и дедуплицируется", () => {
    expect(normalizeAgentModes(['all', 'primary'])).toEqual(['primary', 'subagent']);
  });
});

describe('normalizeAgentModel', () => {
  it('срезает префикс провайдера: id каталога → имя модели', () => {
    expect(normalizeAgentModel({ provider: 'openai', model: 'openai/gpt-4o-mini' }).model)
      .toBe('gpt-4o-mini');
  });

  it('идемпотентна: повторная нормализация ничего не меняет', () => {
    const once = normalizeAgentModel({ provider: 'openai', model: 'openai/gpt-4o' });
    const twice = normalizeAgentModel(once);
    expect(twice.model).toBe('gpt-4o');
    expect(twice).toBe(once);
  });

  it('модель без префикса/без провайдера — определение не меняется (тот же объект)', () => {
    const plain = { id: 'a', provider: 'openai', model: 'gpt-4o' };
    expect(normalizeAgentModel(plain)).toBe(plain);

    const noProvider = { id: 'a', model: 'openai/gpt-4o' };
    expect(normalizeAgentModel(noProvider)).toBe(noProvider);
  });

  it('префикс другого провайдера и пустая половина пары не трогаются', () => {
    expect(normalizeAgentModel({ provider: 'anthropic', model: 'openai/gpt-4o' }).model)
      .toBe('openai/gpt-4o');
    expect(normalizeAgentModel({ provider: 'openai', model: '' }).model).toBe('');
    expect(normalizeAgentModel({ provider: 'openai', model: 'openai/' }).model).toBe('openai/');
  });
});
