/**
 * ADR-155 (аддендум B1): boot-восстановление вопросов пользователю
 * (`engine/question/boot-recovery.ts`).
 *
 * Контракт:
 *  - вопрос возобновляемой сессии (`resume-main`/`replay-by-parent`) **не**
 *    снимается: запись остаётся `pending`, ожидание перевзводится;
 *  - вопрос невозобновляемой сессии (сирота/отказ по бюджету) снимается с
 *    причиной `interrupted` — прежнее поведение;
 *  - boot не пишет tool-результат и не ждёт ответа: `recoverQuestionsOnBoot`
 *    завершается сразу (перевзвод — fire-and-forget).
 */
import { describe, it, expect } from 'vitest';
import type { QuestionItem } from '@itphx/synth-shared';
import { EventBus } from '../../events/bus.js';
import { MemoryQuestionRepository } from '../../storage/memory/questions.js';
import type { BootRecoveryPlan } from '../../sessions/recovery-boot.js';
import { QuestionService } from './service.js';
import { recoverQuestionsOnBoot } from './boot-recovery.js';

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

function createService() {
  const repository = new MemoryQuestionRepository();
  const eventBus = new EventBus();
  const service = new QuestionService({
    repository,
    eventBus,
    // Без таймаута: перевзведённое ожидание не должно сниматься само.
    timeoutMs: 0,
  });
  return { repository, eventBus, service };
}

/** Запись вопроса, оставшаяся от процесса, убитого во время ожидания ответа. */
async function savePending(
  repository: MemoryQuestionRepository,
  record: { id: string; sessionId: string; toolCallId?: string },
): Promise<void> {
  await repository.save({
    id: record.id,
    sessionId: record.sessionId,
    ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}),
    questions: QUESTIONS,
    status: 'pending',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
}

describe('recoverQuestionsOnBoot', () => {
  it('вопрос возобновляемой сессии остаётся pending и перевзводится', async () => {
    const { repository, eventBus, service } = createService();
    const asked: string[] = [];
    eventBus.subscribe('s-resume', (event) => {
      if (event.type === 'user_question.asked') asked.push(event.type);
    });
    await savePending(repository, { id: 'qst_keep', sessionId: 's-resume', toolCallId: 'call_1' });
    await savePending(repository, { id: 'qst_drop', sessionId: 's-orphan' });

    const plans: BootRecoveryPlan[] = [
      { action: 'resume-main', sessionId: 's-resume' },
      { action: 'repair-only', sessionId: 's-orphan' },
    ];
    const result = await recoverQuestionsOnBoot({ questionService: service, plans });

    expect(result).toEqual({ cancelled: 1, kept: 1, rearmed: 1 });
    // Возобновляемая сессия: вопрос не сняли — человек ещё ответит.
    const kept = await repository.get('qst_keep');
    expect(kept?.status).toBe('pending');
    // Ожидание перевзведено: UI снова получает `user_question.asked`.
    expect(asked).toHaveLength(1);
    // Невозобновляемая — прежнее поведение.
    const dropped = await repository.get('qst_drop');
    expect(dropped?.status).toBe('cancelled');
    expect(dropped?.cancelReason).toBe('interrupted');

    // Ожидание не висит: повторный перевзвод отдаёт уже созданное ожидание, а
    // ответ человека доводит его до исхода.
    const outcomePromise = service.rearmPending('qst_keep');
    await service.answer('qst_keep', [['a']]);
    const outcome = await outcomePromise;
    expect(outcome?.status).toBe('answered');
  });

  it('без плана (сбой планирования) — прежнее поведение: снимаются все', async () => {
    const { repository, service } = createService();
    await savePending(repository, { id: 'qst_1', sessionId: 's1', toolCallId: 'call_1' });

    const result = await recoverQuestionsOnBoot({ questionService: service, plans: [] });

    expect(result).toEqual({ cancelled: 1, kept: 0, rearmed: 0 });
    expect((await repository.get('qst_1'))?.status).toBe('cancelled');
  });

  it('вопрос без привязки к вызову не перевзводится (результат некуда писать)', async () => {
    const { repository, service } = createService();
    await savePending(repository, { id: 'qst_nocall', sessionId: 's-resume' });

    const result = await recoverQuestionsOnBoot({
      questionService: service,
      plans: [{ action: 'replay-by-parent', sessionId: 's-resume' }],
    });

    expect(result).toEqual({ cancelled: 0, kept: 1, rearmed: 0 });
    expect((await repository.get('qst_nocall'))?.status).toBe('pending');
  });
});
