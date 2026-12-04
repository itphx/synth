/**
 * ADR-155 (аддендум B1): резолвер `question` (`turn-repair-resolvers.ts`).
 *
 * Контракт — по состоянию durable-записи вопроса:
 *  - `answered` → готовый результат `question.answered` (ждать нечего);
 *  - `pending` → ожидание перевзводится, результат — по исходу ожидания;
 *  - `cancelled` → результат `question.cancelled` с причиной из записи;
 *  - записи нет → `null` (решает стратегия тула: `question` — tombstone);
 *  - ошибка чтения/сервиса → `null` (fail-safe, ход не падает).
 *
 * ADR-155 (аддендум B2): резолвер `approval` — ниже, в своём describe.
 */
import { describe, it, expect } from 'vitest';
import { EventBus } from '../../events/bus.js';
import { MemoryPendingApprovalRepository } from '../../storage/memory/pending-approvals.js';
import { MemoryQuestionRepository } from '../../storage/memory/questions.js';
import { t as sm } from '../system-messages.js';
import { PermissionApprovalManager } from '../permission/approval.js';
import { QuestionService } from '../question/service.js';
import type { QuestionItem, QuestionRecord } from '@itphx/synth-shared';
import type { PendingApprovalRecord } from '../../storage/ports/pending-approval-repository.js';
import type { RepairToolCall } from './turn-repair-replay.js';
import {
  createApprovalResolver,
  createQuestionResolver,
  type ApprovalResolverSource,
} from './turn-repair-resolvers.js';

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

/**
 * ADR-155 (аддендум B2): резолвер `approval` — подтверждение прав как
 * resume-исход.
 *
 * Ключевая мысль: гейт прав стоит **до** исполнения инструмента, поэтому пока
 * висел ask — инструмент не исполнялся. Значит доигрывание после рестарта
 * безопасно для **любого** тула:
 *  - `approved` → вызов исполняется ровно один раз и закрывается `tool`-результатом;
 *  - `denied` → результат-отказ с причиной, исполнения нет;
 *  - не решено → ждём (ожидание перевзведено), как будто рестарта не было;
 *  - записи нет → `null` (решает стратегия тула).
 */
describe('createApprovalResolver (ADR-155, аддендум B2)', () => {
  /** Сохранённое ожидание подтверждения с durable-связкой с вызовом. */
  async function makeManager(
    overrides: Partial<PendingApprovalRecord> = {},
  ): Promise<{
    manager: PermissionApprovalManager;
    repository: MemoryPendingApprovalRepository;
    bus: EventBus;
    source: ApprovalResolverSource;
  }> {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    const manager = new PermissionApprovalManager(bus, { repository });
    await repository.save({
      approvalId: 'approval_call_shell',
      sessionId: 's1',
      callId: 'call_shell',
      toolName: 'execute_shell',
      arguments: { command: 'rm -rf /srv/data' },
      reason: 'shell.* → ask',
      askedAt: new Date().toISOString(),
      // Без таймаута: ожидание не снимается само, тест управляет ответом.
      timeoutMs: 0,
      ...overrides,
    });
    await manager.restoreFromRepository();
    return {
      manager,
      repository,
      bus,
      source: {
        listByCallId: (sessionId) => manager.listByCallId(sessionId),
        rearmPending: (record, opts) => manager.rearmPending(record, opts),
        removePending: (approvalId) => manager.removeRestored(approvalId),
      },
    };
  }

  /** Открытый вызов инструмента, требующего подтверждения. */
  const shellCall: RepairToolCall = {
    id: 'call_shell',
    name: 'execute_shell',
    args: { command: 'rm -rf /srv/data' },
  };

  it('approved → исполняет вызов один раз и закрывает его обычным результатом', async () => {
    const { bus, repository, source } = await makeManager();
    const executed: string[] = [];
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async (call) => {
        executed.push(call.id);
        return { content: 'готово: удалено', metadata: { exit_code: 0 } };
      },
    });

    const pending = resolver(shellCall, { sessionId: 's1' });
    // Ответ «из UI»: ход ждёт, ожидание перевзведено и опубликовано заново.
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_call_shell',
      session_id: 's1',
      action: 'allow',
      once: true,
    });
    const result = await pending;

    expect(executed).toEqual(['call_shell']);
    expect(result!.content).toBe('готово: удалено');
    expect(result!.metadata?.approval).toBe('granted');
    // Доигрывание по durable-решению, а не replay побочного эффекта.
    expect(result!.metadata?.repair).toBe('resumed');
    // Исполнение — один раз: durable-запись ожидания снята, повторный repair
    // (например, ручное «Продолжить» после сбоя записи) её уже не найдёт.
    expect(await repository.list('s1')).toEqual([]);
  });

  it('повторный repair не исполняет инструмент второй раз', async () => {
    const { bus, repository, source } = await makeManager();
    let executions = 0;
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async () => {
        executions += 1;
        return { content: 'первое исполнение' };
      },
    });

    const pending = resolver(shellCall, { sessionId: 's1' });
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_call_shell',
      session_id: 's1',
      action: 'allow',
      once: true,
    });
    await pending;

    // Ожидание снято — **новый** проход (а не тот же экземпляр резолвера: карта
    // ожиданий кешируется на проход) получает `null`, и вызов закроется
    // стратегией тула.
    const nextPass = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async () => {
        executions += 1;
        return { content: 'второе исполнение' };
      },
    });
    expect(await nextPass(shellCall, { sessionId: 's1' })).toBeNull();
    expect(executions).toBe(1);
    expect(await repository.list('s1')).toEqual([]);
  });

  it('denied → результат-отказ с причиной, без исполнения', async () => {
    const { bus, repository, source } = await makeManager();
    const executed: string[] = [];
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async (call) => {
        executed.push(call.id);
        return { content: 'не должно исполняться' };
      },
    });

    const pending = resolver(shellCall, { sessionId: 's1' });
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_call_shell',
      session_id: 's1',
      action: 'deny',
    });
    const result = await pending;

    expect(executed).toEqual([]);
    expect(result!.content).toBe(`Permission denied: ${sm('permission.ask_denied')}`);
    expect(result!.metadata?.is_error).toBe(true);
    expect(result!.metadata?.repair).toBe('denied');
    expect(result!.metadata?.approval_id).toBe('approval_call_shell');
    expect((result!.metadata?.permission as { action?: string }).action).toBe('deny');
    expect(await repository.list('s1')).toEqual([]);
  });

  it('не решено → ход ждёт; ответ из UI разрешает вызов', async () => {
    const { bus, source } = await makeManager();
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async () => ({ content: 'исполнено' }),
    });
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (event) => {
      if (event.type === 'permission.asked') asked.push(event.data as Record<string, unknown>);
    });

    const pending = resolver(shellCall, { sessionId: 's1' });
    await new Promise((r) => setTimeout(r, 10));
    // Ожидание перевзведено: карточка подтверждения снова ушла в UI
    // (`call_id` — durable-связка, по ней резолвер нашёл это ожидание).
    expect(asked.at(-1)?.approval_id).toBe('approval_call_shell');
    expect(asked.at(-1)?.call_id).toBe('call_shell');

    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_call_shell',
      session_id: 's1',
      action: 'allow',
    });

    expect((await pending)!.content).toBe('исполнено');
  });

  it('AbortSignal («Стоп») снимает ожидание — результат «отменено», без исполнения', async () => {
    const { source } = await makeManager();
    const executed: string[] = [];
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async (call) => {
        executed.push(call.id);
        return { content: 'не должно исполняться' };
      },
    });
    const controller = new AbortController();

    const pending = resolver(shellCall, { sessionId: 's1', abortSignal: controller.signal });
    await new Promise((r) => setTimeout(r, 10));
    controller.abort();
    const result = await pending;

    expect(executed).toEqual([]);
    expect(result!.content).toBe(`Permission denied: ${sm('permission.ask_cancelled')}`);
    expect(result!.metadata?.repair).toBe('denied');
  });

  it('срок ожидания истёк пока инстанс лежал → отказ, а не исполнение', async () => {
    const { repository, source } = await makeManager({
      // Срок вышел: 1 мс ожидания и публикация «в прошлом».
      timeoutMs: 1000,
      askedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    let executions = 0;
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async () => {
        executions += 1;
        return { content: 'не должно исполняться' };
      },
    });

    const result = await resolver(shellCall, { sessionId: 's1' });

    expect(executions).toBe(0);
    expect(result!.content).toBe(`Permission denied: ${sm('permission.repair_expired')}`);
    expect(result!.metadata?.is_error).toBe(true);
    // Истёкшая запись снята — иначе карточка висела бы в UI вечно.
    expect(await repository.list('s1')).toEqual([]);
  });

  it('исполнить нечем (тула нет в реестре) → честный текст «вызови повторно»', async () => {
    const { bus, source } = await makeManager();
    const resolver = createApprovalResolver({
      approvals: source,
      // Оркестратор без реестра/скоупа MCP: исполнить невозможно.
      executeApprovedCall: async () => null,
    });

    const pending = resolver(shellCall, { sessionId: 's1' });
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_call_shell',
      session_id: 's1',
      action: 'allow',
    });
    const result = await pending;

    expect(result!.content).toBe(
      sm('permission.repair_granted_not_executed', { tool: 'execute_shell' }),
    );
    expect(result!.metadata?.approval).toBe('granted');
    expect(result!.metadata?.repair).toBe('not_executed');
    expect(result!.metadata?.is_error).toBe(true);
  });

  it('исполнение бросило → null (состояние побочных эффектов неизвестно: решает стратегия)', async () => {
    const { bus, source } = await makeManager();
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async () => {
        throw new Error('исполнитель недоступен');
      },
    });

    const pending = resolver(shellCall, { sessionId: 's1' });
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_call_shell',
      session_id: 's1',
      action: 'allow',
    });

    // Не «не исполнено» (это была бы ложь), а tombstone-текст стратегии.
    expect(await pending).toBeNull();
  });

  it('ожидания нет (нет `callId` / уже решено) → null: решает стратегия тула', async () => {
    const { repository, source } = await makeManager();
    // Legacy-запись без durable-связки.
    await repository.delete('approval_call_shell');
    await repository.save({
      approvalId: 'approval_call_shell',
      sessionId: 's1',
      toolName: 'execute_shell',
      arguments: {},
      reason: '',
      askedAt: new Date().toISOString(),
      timeoutMs: 0,
    });
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async () => ({ content: 'не должно исполняться' }),
    });

    expect(await resolver(shellCall, { sessionId: 's1' })).toBeNull();
  });

  it('сбой чтения ожидания → null (fail-safe)', async () => {
    const resolver = createApprovalResolver({
      approvals: {
        listByCallId: async () => {
          throw new Error('порт недоступен');
        },
        rearmPending: async () => null,
      },
      executeApprovedCall: async () => ({ content: 'не должно исполняться' }),
    });

    expect(await resolver(shellCall, { sessionId: 's1' })).toBeNull();
  });

  it('источник не подключён → null', async () => {
    const resolver = createApprovalResolver({});
    expect(await resolver(shellCall, { sessionId: 's1' })).toBeNull();
  });

  /**
   * ADR-155 (аддендум B2): **durable-решение** до начала хода.
   *
   * Главный сценарий аддендума: после рестарта карточка на экране, человек
   * отвечает **раньше**, чем стартует ход. HTTP-роут фиксирует решение в записи и
   * не снимает её; резолвер начала хода видит решение и сразу исполняет вызов —
   * без второго `permission.asked` и без ожидания.
   */
  it('решение уже зафиксировано (allow) → исполняет сразу, без повторного ask', async () => {
    const { bus, repository, manager } = await makeManager();
    const source: ApprovalResolverSource = {
      listByCallId: (sessionId) => manager.listByCallId(sessionId),
      rearmPending: (record, opts) => manager.rearmPending(record, opts),
      removePending: (approvalId) => manager.removeRestored(approvalId),
    };
    // Ответ человека до старта хода — как HTTP-роут: решение durable.
    await expect(manager.recordPendingDecision('approval_call_shell', 'allow', {
      sessionId: 's1',
      decidedBy: 'user-1',
    })).resolves.toMatchObject({ applied: true });
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (event) => {
      if (event.type === 'permission.asked') asked.push(event.data as Record<string, unknown>);
    });

    let executions = 0;
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async () => {
        executions += 1;
        return { content: 'исполнено' };
      },
    });

    const result = await resolver(shellCall, { sessionId: 's1' });

    expect(result?.content).toBe('исполнено');
    expect(result?.metadata?.repair).toBe('resumed');
    expect(executions).toBe(1);
    // Второго вопроса не было: человек уже ответил.
    expect(asked).toHaveLength(0);
    // Запись снята — повторный проход (новый экземпляр резолвера) уже не
    // исполнит инструмент.
    expect(await repository.list('s1')).toEqual([]);
    const nextPass = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async () => {
        executions += 1;
        return { content: 'второе исполнение' };
      },
    });
    expect(await nextPass(shellCall, { sessionId: 's1' })).toBeNull();
    expect(executions).toBe(1);
  });

  it('решение уже зафиксировано (deny) → отказ с причиной, без исполнения', async () => {
    const { bus, manager, repository } = await makeManager();
    const source: ApprovalResolverSource = {
      listByCallId: (sessionId) => manager.listByCallId(sessionId),
      rearmPending: (record, opts) => manager.rearmPending(record, opts),
      removePending: (approvalId) => manager.removeRestored(approvalId),
    };
    await manager.recordPendingDecision('approval_call_shell', 'deny', { sessionId: 's1' });
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (event) => {
      if (event.type === 'permission.asked') asked.push(event.data as Record<string, unknown>);
    });

    let executions = 0;
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async () => {
        executions += 1;
        return { content: 'не должно исполняться' };
      },
    });

    const result = await resolver(shellCall, { sessionId: 's1' });

    expect(executions).toBe(0);
    expect(result?.content).toBe(`Permission denied: ${sm('permission.ask_denied')}`);
    expect(result?.metadata?.repair).toBe('denied');
    expect(asked).toHaveLength(0);
    expect(await repository.list('s1')).toEqual([]);
  });

  /**
   * ADR-155 (аддендум B2): исход «истёк срок» помечается маркером
   * `approval_expired` (как в boot-пути `turn-repair.ts`), а не общим `denied`:
   * по метаданным видно, что дело в сроке, а не в отказе человека.
   */
  it('срок вышел → маркер repair = approval_expired', async () => {
    const { source } = await makeManager({
      timeoutMs: 1000,
      askedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async () => ({ content: 'не должно исполняться' }),
    });

    const result = await resolver(shellCall, { sessionId: 's1' });
    expect(result?.metadata?.repair).toBe('approval_expired');
    expect(result?.metadata?.is_error).toBe(true);
  });

  /**
   * ADR-155 (аддендум B2) × ADR-115: отправка вложения живёт в коллекторе
   * исходящих частей **того хода**, которого после рестарта нет. Исполнять тул
   * «наполовину» нельзя — поэтому честный отказ «повтори» и запись снимается
   * (иначе подтверждение висело бы, а исполнить его нечем никогда).
   */
  it('send_attachment после рестарта не доигрывается — честный отказ, запись снимается', async () => {
    const { bus, manager, repository } = await makeManager({
      callId: 'call_attach',
      toolName: 'send_attachment',
      arguments: { paths: ['tmp/a.png'] },
    });
    const source: ApprovalResolverSource = {
      listByCallId: (sessionId) => manager.listByCallId(sessionId),
      rearmPending: (record, opts) => manager.rearmPending(record, opts),
      removePending: (approvalId) => manager.removeRestored(approvalId),
    };
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (event) => {
      if (event.type === 'permission.asked') asked.push(event.data as Record<string, unknown>);
    });
    let executions = 0;
    const resolver = createApprovalResolver({
      approvals: source,
      executeApprovedCall: async () => {
        executions += 1;
        return { content: 'не должно исполняться' };
      },
    });

    const result = await resolver(
      { id: 'call_attach', name: 'send_attachment', args: { paths: ['tmp/a.png'] } },
      { sessionId: 's1' },
    );

    expect(executions).toBe(0);
    // Подтверждение даже не запрашивается: исполнить его было бы нечем.
    expect(asked).toHaveLength(0);
    expect(result?.content).toBe(
      sm('permission.repair_not_resumable', { tool: 'send_attachment' }),
    );
    expect(result?.metadata?.repair).toBe('not_executed');
    expect(result?.metadata?.reason).toBe('not_resumable');
    expect(await repository.list('s1')).toEqual([]);
  });
});
