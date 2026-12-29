/**
 * п.13: нормализация секции `project.llm` (`normalizeProjectLlm`) — новые
 * проектные умолчания новых сессий `defaultReasoningLevel`/`defaultMode`.
 *
 * Мусор в JSON-записи не должен ни падать, ни превращаться в «значение по
 * умолчанию»: неизвестный уровень/режим игнорируется (как остальные поля).
 */
import { describe, it, expect } from 'vitest';
import { normalizeProjectLlm, resolveProjectConstraints } from './project-llm.js';

describe('normalizeProjectLlm: defaultReasoningLevel/defaultMode', () => {
  it('валидные значения нормализуются', () => {
    const result = normalizeProjectLlm({ defaultReasoningLevel: 'high', defaultMode: 'yolo' });
    expect(result).toEqual({ defaultReasoningLevel: 'high', defaultMode: 'yolo' });
  });

  it('принимает все значения ReasoningLevel и SessionMode', () => {
    for (const level of ['default', 'none', 'low', 'medium', 'high']) {
      expect(normalizeProjectLlm({ defaultReasoningLevel: level })?.defaultReasoningLevel).toBe(level);
    }
    for (const mode of ['plan', 'act', 'yolo']) {
      expect(normalizeProjectLlm({ defaultMode: mode })?.defaultMode).toBe(mode);
    }
  });

  it('неизвестное значение/мусор игнорируется', () => {
    expect(normalizeProjectLlm({ defaultReasoningLevel: 'ultra', defaultMode: 'turbo' })).toBeUndefined();
    expect(normalizeProjectLlm({ defaultReasoningLevel: 42, defaultMode: {} })).toBeUndefined();
    expect(normalizeProjectLlm({ defaultReasoningLevel: '', defaultMode: '  ' })).toBeUndefined();
  });

  it('мусорное новое поле не теряет остальные поля секции', () => {
    const result = normalizeProjectLlm({
      defaultAgent: 'keeper',
      defaultReasoningLevel: 'ultra',
      defaultMode: 'plan',
    });
    expect(result).toEqual({ defaultAgent: 'keeper', defaultMode: 'plan' });
  });

  it('resolveProjectConstraints читает новые поля из проекта', () => {
    const result = resolveProjectConstraints({
      llm: { defaultReasoningLevel: 'low', defaultMode: 'plan' },
    } as Parameters<typeof resolveProjectConstraints>[0]);
    expect(result).toEqual({ defaultReasoningLevel: 'low', defaultMode: 'plan' });
  });
});
