/**
 * ADR-155 (аддендум B1): резолвер `question` (`turn-repair-resolvers.ts`).
 *
 * Контракт — по состоянию durable-записи вопроса:
 *  - `answered` → готовый результат `question.answered` (ждать нечего);
 *  - `pending` → ожидание перевзводится, результат — по исходу ожидания;
 *  - `cancelled` → результат `question.cancelled` с причиной из записи;
 *  - записи нет → `null` (решает стратегия тула: `question` — tombstone);
 *  - ошибка чтения/сервиса → `null` (fail-safe, ход не падает).
 */
import { describe, it, expect } from 'vitest';
import { EventBus } from '../../events/bus.js';
import { MemoryQuestionRepository } from '../../storage/memory/questions.js';
import { t as sm } from '../system-messages.js';
import { QuestionService } from '../question/service.js';
import type { QuestionItem, QuestionRecord } from '@itphx/synth-shared';
import type { RepairToolCall } from './turn-repair-replay.js';
import { createQuestionResolver } from './turn-repair-resolvers.js';

const QUESTIONS: QuestionItem[] = [
  {
    question: 'Какой вариант?',
    header: 'Выбор',
    options: [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
    ],
  },
];

/** Открытый вызов `question` из истории (нужны только id и имя). */
function questionCall(id = 'call_q'): RepairToolCall {
  return { id, name: 'question', args: { questions: QUESTIONS } };
}

function createService() {
  const repository = new MemoryQuestionRepository();
  const service = new QuestionService({
    repository,
    eventBus: new EventBus(),
    // Без таймаута: перевзведённое ожидание не снимается само.
    timeoutMs: 0,
  });
  return { repository, service };
}

async function saveRecord(
  repository: MemoryQuestionRepository,
  overrides: Partial<QuestionRecord> = {},
): Promise<void> {
  await repository.save({
    id: 'qst_1',
    sessionId: 's1',
    toolCallId: 'call_q',
    questions: QUESTIONS,
    status: 'pending',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
}

describe('createQuestionResolver', () => {
  it('answered → результат из записи, без ожидания', async () => {
    const { repository, service } = createService();
    await saveRecord(repository, { status: 'answered', answers: [['b']] });
    const resolver = createQuestionResolver({
      questionService: service,
      findQuestionByCallId: async () => repository.get('qst_1'),
    });

    const result = await resolver(questionCall(), { sessionId: 's1' });

    expect(result).toBeDefined();
    expect(result!.content).toBe(sm('question.answered', { answers: '"Какой вариант?"="b"' }));
    expect(result!.metadata?.question_id).toBe('qst_1');
    expect(result!.metadata?.answers).toEqual([['b']]);
    // Маркер доигрывания, а не общего `resolved` — видно, как вызов закрылся.
    expect(result!.metadata?.repair).toBe('resumed');
  });

  it('pending → ждёт ответа и отдаёт результат по нему', async () => {
    const { repository, service } = createService();
    await saveRecord(repository);
    const resolver = createQuestionResolver({
      questionService: service,
      findQuestionByCallId: async () => repository.get('qst_1'),
    });

    const pending = resolver(questionCall(), { sessionId: 's1' });
    // Ожидание перевзведено — ответ приходит «из UI».
    await Promise.resolve();
    await service.answer('qst_1', [['a']]);
    const result = await pending;

    expect(result!.content).toBe(sm('question.answered', { answers: '"Какой вариант?"="a"' }));
    expect(result!.metadata?.repair).toBe('resumed');
    expect(result!.metadata?.answers).toEqual([['a']]);
  });

  it('pending + AbortSignal → результат с причиной aborted', async () => {
    const { repository, service } = createService();
    await saveRecord(repository);
    const resolver = createQuestionResolver({
      questionService: service,
      findQuestionByCallId: async () => repository.get('qst_1'),
    });
    const controller = new AbortController();

    const pending = resolver(questionCall(), { sessionId: 's1', abortSignal: controller.signal });
    await Promise.resolve();
    controller.abort();
    const result = await pending;

    expect(result!.content).toBe(sm('question.cancelled', { reason: 'aborted' }));
    expect(result!.metadata?.reason).toBe('aborted');
    expect(result!.metadata?.repair).toBe('cancelled');
  });

  it('cancelled → результат с причиной из записи', async () => {
    const { repository, service } = createService();
    await saveRecord(repository, { status: 'cancelled', cancelReason: 'timeout' });
    const resolver = createQuestionResolver({
      questionService: service,
      findQuestionByCallId: async () => repository.get('qst_1'),
    });

    const result = await resolver(questionCall(), { sessionId: 's1' });

    expect(result!.content).toBe(sm('question.cancelled', { reason: 'timeout' }));
    expect(result!.metadata?.reason).toBe('timeout');
    expect(result!.metadata?.is_error).toBe(true);
  });

  it('записи нет → null (тогда решает стратегия тула: tombstone)', async () => {
    const { service } = createService();
    const resolver = createQuestionResolver({
      questionService: service,
      findQuestionByCallId: async () => null,
    });

    expect(await resolver(questionCall(), { sessionId: 's1' })).toBeNull();
  });

  it('ошибка чтения записи → null (fail-safe)', async () => {
    const { service } = createService();
    const resolver = createQuestionResolver({
      questionService: service,
      findQuestionByCallId: async () => {
        throw new Error('порт недоступен');
      },
    });

    expect(await resolver(questionCall(), { sessionId: 's1' })).toBeNull();
  });

  it('сервис/чтение не подключены → null', async () => {
    const resolver = createQuestionResolver({});
    expect(await resolver(questionCall(), { sessionId: 's1' })).toBeNull();
  });

  it('запись закрыли между чтением и перевзводом → ответ, а не tombstone', async () => {
    const { repository, service } = createService();
    await saveRecord(repository);
    let reads = 0;
    const resolver = createQuestionResolver({
      questionService: {
        // Первый `rearmPending` видит уже закрытую запись — «гонка» с ответом.
        rearmPending: async () => null,
      },
      findQuestionByCallId: async () => {
        reads += 1;
        return reads === 1
          ? repository.get('qst_1')
          : { ...(await repository.get('qst_1'))!, status: 'answered', answers: [['b']] };
      },
    });

    const result = await resolver(questionCall(), { sessionId: 's1' });

    expect(result!.content).toBe(sm('question.answered', { answers: '"Какой вариант?"="b"' }));
    // Сервис не участвовал в ожидании — только в перевзводе.
    await service.cancel('qst_1', 'test');
  });
});
