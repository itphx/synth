// ADR-119/ADR-148 (этап 5): занятость контекста считается по **той же** истории,
// что уйдёт модели — с вырезанными выключенными ходами.
//
// Причина отдельного шва: `estimatePromptTokens` отбрасывает сообщения с флагом
// `disabled`, но не знает про «хвост» выключенной реплики (assistant/tool/error
// до следующей user-реплики). Его вырезает `suppressDisabledTurns`, и именно это
// делает сборка промпта (`phases/process-setup.ts`). Если оценку считать по
// сырой истории, `context_usage` (а с этапа 5 — и кэш в записи сессии) завышен
// ровно на подавленный хвост.
import { describe, expect, it, vi } from 'vitest';
import { MessageRole, type Session, type Message } from '@itphx/synth-shared';
import { computeContextUsage } from './context-usage.js';

function msg(partial: Partial<Message> & { role: MessageRole }): Message {
  const { role, ...rest } = partial;
  return {
    id: rest.id ?? `m-${Math.random().toString(36).slice(2, 8)}`,
    parts: [],
    content: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...rest,
    role,
  } as Message;
}

function sessionWith(messages: Message[]): Session {
  return {
    id: 's1',
    settings: { provider: 'p', model: 'model-a' },
    messages,
    pendingMessages: [],
    checkpoints: [],
    stickyNotes: [],
    references: [],
  } as unknown as Session;
}

const source = (tokens: number, window = 1000) => ({
  estimatePromptTokens: vi.fn((_: Session) => tokens),
  getContextWindow: vi.fn((_: string | undefined) => window),
});

describe('computeContextUsage: выключенные ходы не учитываются', () => {
  it('хвост выключенной реплики вырезан до подсчёта', () => {
    const messages = [
      msg({ role: MessageRole.USER, content: 'первый' }),
      msg({ role: MessageRole.ASSISTANT, content: 'ответ' }),
      // Выключенная реплика: её ход (assistant/tool ниже) тоже не должен считаться.
      msg({ role: MessageRole.USER, content: 'выключенный вопрос', disabled: true }),
      msg({ role: MessageRole.ASSISTANT, content: 'ответ на выключенный' }),
      msg({ role: MessageRole.TOOL, content: 'результат инструмента' } as Partial<Message> & { role: MessageRole }),
      msg({ role: MessageRole.USER, content: 'следующий вопрос' }),
      msg({ role: MessageRole.ASSISTANT, content: 'финальный ответ' }),
    ];
    const src = source(1234);

    const usage = computeContextUsage(src, sessionWith(messages));

    expect(usage).toEqual({ tokens: 1234, limit: 1000, estimated: false });
    const arg = src.estimatePromptTokens.mock.calls[0]?.[0] as unknown as Session;
    const byContent = new Map(arg.messages.map((m) => [m.content, m]));
    // Активные ходы остаются активными.
    expect(byContent.get('первый')!.disabled).not.toBe(true);
    expect(byContent.get('следующий вопрос')!.disabled).not.toBe(true);
    expect(byContent.get('финальный ответ')!.disabled).not.toBe(true);
    // Выключенная реплика и её хвост помечены `disabled` — `estimatePromptTokens`
    // их отбрасывает (без правки хвост считался как активный).
    expect(byContent.get('выключенный вопрос')!.disabled).toBe(true);
    expect(byContent.get('ответ на выключенный')!.disabled).toBe(true);
    expect(byContent.get('результат инструмента')!.disabled).toBe(true);
  });

  it('без выключенных сообщений сессия передаётся как есть (без копии)', () => {
    const session = sessionWith([
      msg({ role: MessageRole.USER, content: 'привет' }),
      msg({ role: MessageRole.ASSISTANT, content: 'ответ' }),
    ]);
    const src = source(10);

    computeContextUsage(src, session);

    expect(src.estimatePromptTokens.mock.calls[0]?.[0]).toBe(session);
  });

  it('окно неизвестно → фоллбэк-окно и estimated: true (поведение прежнее)', () => {
    const src = source(500, 0);
    const usage = computeContextUsage(src, sessionWith([msg({ role: MessageRole.USER, content: 'x' })]));

    expect(usage.estimated).toBe(true);
    expect(usage.limit).toBeGreaterThan(0);
    expect(usage.tokens).toBe(500);
  });

  it('источник без счётчика → tokens: 0, без падения', () => {
    const usage = computeContextUsage({} as never, sessionWith([]));
    expect(usage.tokens).toBe(0);
  });
});
