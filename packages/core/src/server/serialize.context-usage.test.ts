// ADR-148 (этап 5): кэш занятости контекста в DTO `context_usage`.
//
// Смысл проверок: сводка сессии (`GET /sessions/:id`) отдаёт **тот же** DTO, что
// и прежде, но берёт `tokens`/`limit`/`estimated` из записи сессии
// (`contextTokens`/`contextWindow`), которую пишут финализация хода и
// компактизация. Кэша нет — прежний расчёт оптимизатором (по истории).
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONTEXT_WINDOW } from '@itphx/synth-shared';
import { serializeSession } from './serialize.js';
import type { Session } from '@itphx/synth-shared';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    title: 'Сессия',
    projectId: 'p1',
    ownerId: 'u1',
    userId: 'u1',
    mode: 'act',
    planApproved: false,
    agentRole: 'leader',
    settings: { provider: 'p', model: 'm' },
    status: {},
    messages: [],
    pendingMessages: [],
    checkpoints: [],
    stickyNotes: [],
    references: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as unknown as Session;
}

/** Оптимизатор-заглушка: считает, что в контексте 999 токенов, окно 1000. */
function makeOptimizer() {
  return {
    estimatePromptTokens: vi.fn(() => 999),
    getContextWindow: vi.fn(() => 1000),
  };
}

describe('serializeSession: context_usage из кэша записи сессии (ADR-148 этап 5)', () => {
  it('кэш есть → значение берётся из записи, оптимизатор не вызывается', () => {
    const optimizer = makeOptimizer();
    const session = makeSession({ contextTokens: 1234, contextWindow: 8000 });

    const dto = serializeSession(session, { contextOptimizer: optimizer });

    expect(dto.context_usage).toEqual({ tokens: 1234, limit: 8000, estimated: false });
    expect(optimizer.estimatePromptTokens).not.toHaveBeenCalled();
    expect(optimizer.getContextWindow).not.toHaveBeenCalled();
  });

  it('кэш есть, окно неизвестно (0) → фоллбэк-окно и estimated: true', () => {
    const session = makeSession({ contextTokens: 500, contextWindow: 0 });

    const dto = serializeSession(session, { contextOptimizer: makeOptimizer() });

    expect(dto.context_usage).toEqual({
      tokens: 500,
      limit: DEFAULT_CONTEXT_WINDOW,
      estimated: true,
    });
  });

  it('кэш есть без окна → прежнее поведение: окно считается оптимизатором', () => {
    const optimizer = makeOptimizer();
    const session = makeSession({ contextTokens: 700 });

    const dto = serializeSession(session, { contextOptimizer: optimizer });

    // Окно неизвестно из кэша — берём фоллбэк, а не окно модели: кэш хранит
    // и окно (пара), иначе сводка разошлась бы с сохранённым значением.
    expect(dto.context_usage).toEqual({
      tokens: 700,
      limit: DEFAULT_CONTEXT_WINDOW,
      estimated: true,
    });
    expect(optimizer.estimatePromptTokens).not.toHaveBeenCalled();
  });

  it('кэша нет → прежний расчёт по истории (оптимизатор вызывается)', () => {
    const optimizer = makeOptimizer();
    const dto = serializeSession(makeSession(), { contextOptimizer: optimizer });

    expect(dto.context_usage).toEqual({ tokens: 999, limit: 1000, estimated: false });
    expect(optimizer.estimatePromptTokens).toHaveBeenCalledTimes(1);
  });

  it('мусор в кэше (отрицательное/NaN) → трактуется как 0, а не как «кэша нет»', () => {
    const session = makeSession({ contextTokens: -5, contextWindow: 4000 });

    const dto = serializeSession(session, { contextOptimizer: makeOptimizer() });

    expect(dto.context_usage).toEqual({ tokens: 0, limit: 4000, estimated: false });
  });

  it('без оптимизатора поля context_usage в DTO нет (как прежде)', () => {
    const dto = serializeSession(makeSession({ contextTokens: 10, contextWindow: 100 }));
    expect(dto.context_usage).toBeUndefined();
  });
});
