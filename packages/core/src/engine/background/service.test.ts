/**
 * Этап 1 roadmap 0.13 (блок 4): единый реестр фоновых прогонов
 * (`engine/background/service.ts`) — фоновые саб-агенты (PROP-096).
 *
 * Проверяется жизненный цикл фонового прогона:
 *   • регистрация (`startSubagent`) — запись `running` со всеми полями;
 *   • лимиты сессии (`maxSubagentsPerSession`/`maxRunsPerSession`);
 *   • завершение (`finish`) — терминальный статус, идемпотентность;
 *   • терминальные события `child.completed`/`child.failed`/`child.cancelled`
 *     в канале **родителя**;
 *   • уведомление родителя (сообщение роли USER с конвертом `<subagent …>`);
 *   • остановка (`stop`) — хэндл отмены в памяти процесса;
 *   • восстановление при старте (`recoverOnStart`) — `running → orphaned`;
 *   • retention-очистка (`prune`/`startBackgroundRunPruner`).
 *
 * Изолированно: memory-порт реестра, шина событий без подписчиков, без сети.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { MessageRole } from '@itphx/synth-shared';
import type { Message } from '@itphx/synth-shared';
import { EventBus } from '../../events/bus.js';
import { MemoryBackgroundRunRepository } from '../../storage/memory/background-runs.js';
import { BackgroundRunService, BACKGROUND_RUN_ID_PREFIX } from './service.js';
import { startBackgroundRunPruner } from './prune.js';
import { BackgroundLimitExceededError, type BackgroundRunLimits } from './types.js';

interface Notification {
  sessionId: string;
  message: Message;
}

/**
 * Собрать сервис на memory-порте. `limits` — по умолчанию без ограничений
 * (0 = «без лимита»), чтобы отдельные кейсы не влияли друг на друга.
 */
function createService(opts?: {
  limits?: Partial<BackgroundRunLimits>;
  onNotifyParent?: (sessionId: string, message: Message) => void | Promise<void>;
  getChildSessionIds?: (sessionId: string) => Promise<string[]>;
  isTurnActive?: (sessionId: string) => Promise<boolean>;
  resolveRootSessionId?: (
    sessionId: string,
  ) => Promise<{ id: string; title?: string } | null>;
  logger?: { warn?: (message: string) => void; error?: (message: string) => void };
}) {
  const repository = new MemoryBackgroundRunRepository();
  const eventBus = new EventBus();
  const notifications: Notification[] = [];
  let counter = 0;
  const service = new BackgroundRunService({
    repository,
    eventBus,
    limits: {
      maxSubagentsPerSession: 0,
      maxProcessesPerSession: 0,
      maxRunsPerSession: 0,
      ...(opts?.limits ?? {}),
    },
    // Уникальные id: иначе записи перетирают друг друга в порту.
    generateId: () => `id-${++counter}`,
    onNotifyParent: opts?.onNotifyParent
      ?? ((sessionId: string, message: Message) => {
        notifications.push({ sessionId, message });
      }),
    ...(opts?.getChildSessionIds ? { getChildSessionIds: opts.getChildSessionIds } : {}),
    ...(opts?.isTurnActive ? { isTurnActive: opts.isTurnActive } : {}),
    ...(opts?.resolveRootSessionId ? { resolveRootSessionId: opts.resolveRootSessionId } : {}),
    ...(opts?.logger ? { logger: opts.logger } : {}),
  });
  return { repository, eventBus, service, notifications };
}

describe('BackgroundRunService — регистрация фонового саб-агента', () => {
  it('startSubagent пишет запись running со всеми полями', async () => {
    const { service, repository } = createService();

    const record = await service.startSubagent({
      sessionId: 'parent-1',
      childSessionId: 'child-1',
      agentRole: 'explore',
      description: 'разобрать репозиторий',
      projectId: 'proj-1',
    });

    expect(record.id.startsWith(BACKGROUND_RUN_ID_PREFIX)).toBe(true);
    expect(record.kind).toBe('subagent');
    expect(record.status).toBe('running');
    expect(record.sessionId).toBe('parent-1');
    expect(record.childSessionId).toBe('child-1');
    expect(record.agentRole).toBe('explore');
    expect(record.description).toBe('разобрать репозиторий');
    expect(record.projectId).toBe('proj-1');
    expect(record.startedAt).toBeTruthy();
    expect(record.updatedAt).toBe(record.startedAt);
    expect(record.finishedAt).toBeUndefined();

    // Запись видна через порт (сервис — тонкая обёртка над ним).
    const stored = await repository.get(record.id);
    expect(stored).toMatchObject({ id: record.id, status: 'running' });
  });

  it('startSubagent публикует child.started в канал родителя', async () => {
    const { service, eventBus } = createService();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe('parent-1', (e) => events.push({ type: e.type, data: e.data }));

    const record = await service.startSubagent({
      sessionId: 'parent-1',
      childSessionId: 'child-1',
      agentRole: 'explore',
      description: 'разобрать репозиторий',
    });

    const started = events.find((e) => e.type === 'child.started');
    expect(started).toBeDefined();
    expect(started!.data.child_session_id).toBe('child-1');
    expect(started!.data.parent_session_id).toBe('parent-1');
    expect(started!.data.description).toBe('разобрать репозиторий');
    expect(started!.data.agent_role).toBe('explore');
    expect(started!.data.background_run_id).toBe(record.id);
  });

  it('startProcess публикует process.started в канал владельца', async () => {
    const { service, eventBus } = createService();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe('parent-1', (e) => events.push({ type: e.type, data: e.data }));

    const record = await service.startProcess({
      sessionId: 'parent-1',
      command: 'npm test',
      cwd: '/work',
    });

    const started = events.find((e) => e.type === 'process.started');
    expect(started).toBeDefined();
    expect(started!.data.background_run_id).toBe(record.id);
    expect(started!.data.command).toBe('npm test');
    expect(started!.data.cwd).toBe('/work');
    // Старт саб-агента не публикует событий процесса.
    expect(events.filter((e) => e.type === 'child.started')).toHaveLength(0);
  });

  it('запись видна через list({sessionId, status})', async () => {
    const { service } = createService();

    const record = await service.startSubagent({
      sessionId: 'parent-1',
      childSessionId: 'child-1',
    });

    const running = await service.list({ sessionId: 'parent-1', status: 'running' });
    expect(running).toHaveLength(1);
    expect(running[0]!.id).toBe(record.id);

    // Другая сессия/статус — запись не выдаётся (фильтры по «И»).
    expect(await service.list({ sessionId: 'parent-2', status: 'running' })).toHaveLength(0);
    expect(await service.list({ sessionId: 'parent-1', status: 'completed' })).toHaveLength(0);
  });
});

describe('BackgroundRunService — лимиты сессии', () => {
  it('maxSubagentsPerSession: второй фоновый саб-агент той же сессии — BackgroundLimitExceededError', async () => {
    const { service } = createService({ limits: { maxSubagentsPerSession: 1 } });

    await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });

    const error = await service
      .startSubagent({ sessionId: 'parent-1', childSessionId: 'child-2' })
      .then(() => null)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BackgroundLimitExceededError);
    expect((error as BackgroundLimitExceededError).limitKind).toBe('subagents');
    expect((error as BackgroundLimitExceededError).limit).toBe(1);
    expect((error as BackgroundLimitExceededError).code).toBe('background_limit_exceeded');
  });

  it('лимит другой сессии не мешает', async () => {
    const { service } = createService({ limits: { maxSubagentsPerSession: 1 } });

    await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });
    const other = await service.startSubagent({ sessionId: 'parent-2', childSessionId: 'child-2' });

    expect(other.status).toBe('running');
    expect(other.sessionId).toBe('parent-2');
  });

  it('после завершения прогона лимит освобождается', async () => {
    const { service } = createService({ limits: { maxSubagentsPerSession: 1 } });

    const first = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });
    await service.finish(first.id, { status: 'completed', summary: 'ok' });

    const second = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-2' });
    expect(second.status).toBe('running');
  });

  it('maxRunsPerSession: лимит одновременно идущих прогонов сессии-владельца', async () => {
    const { service } = createService({ limits: { maxRunsPerSession: 1 } });

    await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });

    const error = await service
      .startSubagent({ sessionId: 'parent-1', childSessionId: 'child-2' })
      .then(() => null)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BackgroundLimitExceededError);
    expect((error as BackgroundLimitExceededError).limitKind).toBe('runs');
  });

  it('maxRunsPerSession: 10 завершённых прогонов не блокируют новый запуск (регресс)', async () => {
    const { service } = createService({ limits: { maxRunsPerSession: 10 } });

    // История реестра: 10 терминальных записей (как в реальной сессии после
    // десяти завершённых фоновых прогонов). Их чистит retention-прунер, и
    // лимитом они считаться не должны.
    for (let i = 0; i < 10; i += 1) {
      const done = await service.startSubagent({
        sessionId: 'parent-1',
        childSessionId: `child-done-${i}`,
      });
      await service.finish(done.id, { status: 'completed', summary: 'ok' });
    }

    const fresh = await service.startSubagent({
      sessionId: 'parent-1',
      childSessionId: 'child-new',
    });
    expect(fresh.status).toBe('running');
  });

  it('maxRunsPerSession: 10 идущих прогонов — отказ background_limit_exceeded (runs)', async () => {
    const { service } = createService({ limits: { maxRunsPerSession: 10 } });

    for (let i = 0; i < 10; i += 1) {
      await service.startSubagent({ sessionId: 'parent-1', childSessionId: `child-${i}` });
    }

    const error = await service
      .startSubagent({ sessionId: 'parent-1', childSessionId: 'child-11' })
      .then(() => null)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BackgroundLimitExceededError);
    expect((error as BackgroundLimitExceededError).limitKind).toBe('runs');
    expect((error as BackgroundLimitExceededError).limit).toBe(10);
    expect((error as BackgroundLimitExceededError).code).toBe('background_limit_exceeded');
  });

  it('maxRunsPerSession: смешанный набор — считаются только идущие, обоих видов', async () => {
    const { service } = createService({ limits: { maxRunsPerSession: 2 } });

    // Пять завершённых прогонов лимит не занимают.
    for (let i = 0; i < 5; i += 1) {
      const done = await service.startSubagent({
        sessionId: 'parent-1',
        childSessionId: `child-done-${i}`,
      });
      await service.finish(done.id, { status: 'failed', summary: 'boom' });
    }
    // Прогон, прерванный рестартом (`orphaned`), — тоже терминальная запись.
    await service.startProcess({ sessionId: 'parent-1', command: 'sleep 9', cwd: '/tmp' });
    await service.recoverOnStart();

    // Живые прогоны разных видов считаются вместе: саб-агент + процесс = 2.
    await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-live' });
    await service.startProcess({ sessionId: 'parent-1', command: 'sleep 1', cwd: '/tmp' });

    const error = await service
      .startProcess({ sessionId: 'parent-1', command: 'sleep 2', cwd: '/tmp' })
      .then(() => null)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BackgroundLimitExceededError);
    expect((error as BackgroundLimitExceededError).limitKind).toBe('runs');
  });
});

describe('BackgroundRunService — завершение прогона', () => {
  it('finish: терминальный статус, summary и finishedAt', async () => {
    const { service, repository } = createService();

    const record = await service.startSubagent({
      sessionId: 'parent-1',
      childSessionId: 'child-1',
      agentRole: 'explore',
    });
    const finished = await service.finish(record.id, { status: 'completed', summary: 'готово' });

    expect(finished?.status).toBe('completed');
    expect(finished?.summary).toBe('готово');
    expect(finished?.finishedAt).toBeTruthy();
    expect(finished?.updatedAt).toBe(finished?.finishedAt);

    const stored = await repository.get(record.id);
    expect(stored?.status).toBe('completed');
    expect(stored?.summary).toBe('готово');
  });

  it('finish идемпотентен: повторный вызов не меняет запись и не дублирует уведомление', async () => {
    const { service, eventBus, notifications } = createService();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe('parent-1', (e) => events.push({ type: e.type, data: e.data }));

    const record = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });
    const first = await service.finish(record.id, { status: 'completed', summary: 'готово' });
    const second = await service.finish(record.id, { status: 'failed', summary: 'другой итог' });

    // Запись не переписана вторым вызовом.
    expect(second?.status).toBe('completed');
    expect(second?.summary).toBe('готово');
    expect(second?.finishedAt).toBe(first?.finishedAt);

    // Уведомление родителя — ровно одно.
    expect(notifications).toHaveLength(1);
    // Терминальное событие — ровно одно.
    expect(events.filter((e) => e.type === 'child.completed')).toHaveLength(1);
  });

  it('finish для неизвестного прогона → null', async () => {
    const { service } = createService();
    expect(await service.finish('bgr_missing', { status: 'completed' })).toBeNull();
  });

  it('finish failed → событие child.failed в канале родителя', async () => {
    const { service, eventBus } = createService();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe('parent-1', (e) => events.push({ type: e.type, data: e.data }));

    const record = await service.startSubagent({
      sessionId: 'parent-1',
      childSessionId: 'child-1',
      description: 'упасть',
    });
    await service.finish(record.id, { status: 'failed', summary: 'boom' });

    const failed = events.find((e) => e.type === 'child.failed');
    expect(failed).toBeDefined();
    expect(failed!.data.child_session_id).toBe('child-1');
    expect(failed!.data.parent_session_id).toBe('parent-1');
    expect(failed!.data.state).toBe('failed');
    expect(failed!.data.background_run_id).toBe(record.id);
  });

  it('finish cancelled → событие child.cancelled в канале родителя', async () => {
    const { service, eventBus } = createService();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe('parent-1', (e) => events.push({ type: e.type, data: e.data }));

    const record = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });
    await service.finish(record.id, { status: 'cancelled', summary: 'остановлен' });

    const cancelled = events.find((e) => e.type === 'child.cancelled');
    expect(cancelled).toBeDefined();
    expect(cancelled!.data.child_session_id).toBe('child-1');
    expect(cancelled!.data.parent_session_id).toBe('parent-1');
    expect(cancelled!.data.state).toBe('cancelled');
    expect(cancelled!.data.background_run_id).toBe(record.id);
  });
});

describe('BackgroundRunService — уведомление родителя', () => {
  it('onNotifyParent вызван ровно один раз с сообщением-конвертом', async () => {
    const onNotifyParent = vi.fn();
    const { service } = createService({ onNotifyParent });

    const record = await service.startSubagent({
      sessionId: 'parent-1',
      childSessionId: 'child-1',
      description: 'собрать отчёт',
    });
    await service.finish(record.id, { status: 'completed', summary: 'отчёт готов' });

    expect(onNotifyParent).toHaveBeenCalledTimes(1);
    const [sessionId, message] = onNotifyParent.mock.calls[0] as [string, Message];
    expect(sessionId).toBe('parent-1');

    // Сообщение видно модели: роль USER, не скрытое, не эфемерное.
    expect(message.role).toBe(MessageRole.USER);
    expect(message.hidden).not.toBe(true);
    expect(message.ephemeral).not.toBe(true);
    expect(message.author).toBe('Subagent');

    // Конверт результата фонового прогона.
    expect(message.content).toContain('<subagent sessionID="child-1" state="completed"');
    expect(message.content).toContain('отчёт готов');
    expect(message.content).toContain('</subagent>');

    expect(message.metadata?.type).toBe('background_run_result');
    expect(message.metadata?.background_run_id).toBe(record.id);
    expect(message.metadata?.child_session_id).toBe('child-1');
    expect(message.metadata?.state).toBe('completed');
  });

  it('уведомление при сбое несёт state=failed', async () => {
    const { service, notifications } = createService();

    const record = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });
    await service.finish(record.id, { status: 'failed', summary: 'ошибка' });

    expect(notifications).toHaveLength(1);
    const message = notifications[0]!.message;
    expect(message.metadata?.state).toBe('failed');
    expect(message.content).toContain('state="failed"');
    expect(message.content).toContain('ошибка');
  });

  it('уведомление о фоновом процессе несёт метки прогона (старт/финиш/длительность/код)', async () => {
    const { service, notifications } = createService();

    const record = await service.startProcess({
      sessionId: 'parent-1',
      command: 'npm test',
      cwd: '/work',
      processId: 'proc_test',
    });
    await service.finish(record.id, {
      status: 'completed',
      summary: '5 passed',
      exitCode: 0,
      signal: 'SIGTERM',
    });

    expect(notifications).toHaveLength(1);
    const message = notifications[0]!.message;
    expect(message.metadata?.started_at).toBe(record.startedAt);
    expect(message.metadata?.finished_at).toBeTruthy();
    expect(typeof message.metadata?.duration_ms).toBe('number');
    expect(message.metadata?.exit_code).toBe(0);
    expect(message.metadata?.signal).toBe('SIGTERM');
    expect(message.metadata?.command).toBe('npm test');
    expect(message.metadata?.cwd).toBe('/work');
    // Конверт для модели: `processID` — адрес записи реестра (bgr_…), по нему
    // работают process_logs/process_stop; `execId` — id порта исполнения (proc_…).
    expect(message.content).toContain(`<process processID="${record.id}"`);
    expect(message.content).toContain('execId="proc_test"');
    expect(message.content).toContain('state="exited"');
    // `process_id` в метаданных остаётся id порта исполнения (как и раньше).
    expect(message.metadata?.process_id).toBe('proc_test');
  });

  it('уведомление о саб-агентате несёт роль агента и метки прогона', async () => {
    const { service, notifications } = createService();

    const record = await service.startSubagent({
      sessionId: 'parent-1',
      childSessionId: 'child-1',
      agentRole: 'explore',
      description: 'собрать отчёт',
    });
    await service.finish(record.id, { status: 'completed', summary: 'отчёт готов' });

    const message = notifications[0]!.message;
    expect(message.metadata?.agent_role).toBe('explore');
    expect(message.metadata?.description).toBe('собрать отчёт');
    expect(message.metadata?.started_at).toBe(record.startedAt);
    expect(message.metadata?.finished_at).toBeTruthy();
    expect(typeof message.metadata?.duration_ms).toBe('number');
    // Конверт закрывает <summary> — иначе модель/парсер не разбирает блок.
    expect(message.content).toContain('<summary>');
    expect(message.content).toContain('</summary>');
    expect(message.content).toContain('отчёт готов');
  });

  it('уведомление несёт <todos> и metadata.todos, если список есть в записи', async () => {
    const { service, notifications } = createService();

    const record = await service.startSubagent({
      sessionId: 'parent-1',
      childSessionId: 'child-1',
      description: 'собрать отчёт',
    });
    const todos = [
      { id: 't1', content: 'шаг 1', status: 'completed', priority: 'medium' },
      { id: 't2', content: 'шаг 2', status: 'pending', priority: 'high' },
    ];
    await service.finish(record.id, { status: 'completed', summary: 'отчёт готов', metadata: { todos } });

    const message = notifications[0]!.message;
    expect(message.content).toContain('<summary>');
    expect(message.content).toContain('<todos>');
    expect(message.content).toContain('шаг 1');
    expect(message.content).toContain('шаг 2');
    expect(message.content).toContain('</todos>');
    expect(message.metadata?.todos).toEqual(todos);
  });

  it('без todos конверт прежний (секции <todos> нет)', async () => {
    const { service, notifications } = createService();

    const record = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });
    await service.finish(record.id, { status: 'completed', summary: 'итог' });

    const message = notifications[0]!.message;
    expect(message.content).not.toContain('<todos>');
    expect(message.metadata?.todos).toBeUndefined();
  });

  it('длинный список todo в уведомлении капнут (30 пунктов + маркер усечения)', async () => {
    const { service, notifications } = createService();

    const record = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });
    const todos = Array.from({ length: 31 }, (_v, idx) => ({
      id: `t${idx + 1}`,
      content: `пункт ${idx + 1}`,
      status: 'pending',
      priority: 'medium',
    }));
    await service.finish(record.id, { status: 'completed', summary: 'итог', metadata: { todos } });

    const message = notifications[0]!.message;
    expect(message.content).toContain('пункт 30');
    expect(message.content).not.toContain('пункт 31');
    expect(message.content).toContain('... and 1 more');
    // В metadata — полный массив (данные для UI/аналитики).
    expect((message.metadata?.todos as unknown[]).length).toBe(31);
  });

  it('без onNotifyParent сервис работает без уведомлений (точка сборки не задана)', async () => {
    const repository = new MemoryBackgroundRunRepository();
    const service = new BackgroundRunService({
      repository,
      eventBus: new EventBus(),
      limits: { maxSubagentsPerSession: 0, maxProcessesPerSession: 0, maxRunsPerSession: 0 },
    });

    const record = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });
    const finished = await service.finish(record.id, { status: 'completed', summary: 'ok' });
    expect(finished?.status).toBe('completed');
  });
});

/**
 * ADR-126 §5: запуск человеком (`origin: 'user'`) **не будит агента** —
 * терминальный переход не инжектит USER-сообщение и не ставит автоход.
 * Уведомление родителя (ADR-113 §4) остаётся для запусков агента.
 */
describe('BackgroundRunService — запуск человеком не будит агента (ADR-126 §5)', () => {
  it('finish прогона с metadata.origin=user не уведомляет родителя', async () => {
    const { service, notifications } = createService();

    const record = await service.startProcess({
      sessionId: 'parent-1',
      command: './scripts/dev.sh',
      cwd: '/tmp',
      metadata: { origin: 'user' },
    });
    await service.finish(record.id, { status: 'completed', summary: 'готово' });

    expect(notifications).toHaveLength(0);
  });

  it('finish прогона с metadata.origin=agent уведомляет родителя', async () => {
    const { service, notifications } = createService();

    const record = await service.startProcess({
      sessionId: 'parent-1',
      command: './scripts/dev.sh',
      cwd: '/tmp',
      metadata: { origin: 'agent' },
    });
    await service.finish(record.id, { status: 'completed', summary: 'готово' });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sessionId).toBe('parent-1');
  });

  it('finish прогона без metadata уведомляет родителя (прежнее поведение)', async () => {
    const { service, notifications } = createService();

    const record = await service.startProcess({
      sessionId: 'parent-1',
      command: './scripts/dev.sh',
      cwd: '/tmp',
    });
    await service.finish(record.id, { status: 'completed', summary: 'готово' });

    expect(notifications).toHaveLength(1);
  });

  it('startProcess кладёт metadata в запись реестра', async () => {
    const { service } = createService();

    const record = await service.startProcess({
      sessionId: 'parent-1',
      command: './scripts/dev.sh',
      cwd: '/tmp',
      metadata: { origin: 'user', note: 'из UI' },
    });

    expect(record.metadata).toMatchObject({ origin: 'user', note: 'из UI' });
  });
});

describe('BackgroundRunService — остановка прогона', () => {
  it('stop вызывает зарегистрированный хэндл отмены с reason', async () => {
    const { service } = createService();
    const record = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });

    const reasons: Array<string | undefined> = [];
    service.registerAbort(record.id, (reason) => reasons.push(reason));

    expect(await service.stop(record.id, 'user request')).toBe(true);
    expect(reasons).toEqual(['user request']);
  });

  it('stop без зарегистрированного хэндла → false', async () => {
    const { service } = createService();
    const record = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });

    expect(await service.stop(record.id)).toBe(false);
  });

  it('после finish хэндл отмены снимается (прогон завершён — отменять нечего)', async () => {
    const { service } = createService();
    const record = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });

    const abort = vi.fn();
    service.registerAbort(record.id, abort);
    await service.finish(record.id, { status: 'completed', summary: 'ok' });

    expect(await service.stop(record.id)).toBe(false);
    expect(abort).not.toHaveBeenCalled();
  });
});

describe('BackgroundRunService — stopBySession (Стоп сессии и её детей)', () => {
  it('отменяет только running-прогоны своей сессии, терминальные и чужие не трогает', async () => {
    const { service } = createService();
    const running = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });
    const finished = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-2' });
    await service.finish(finished.id, { status: 'completed', summary: 'ok' });
    const foreign = await service.startSubagent({ sessionId: 'parent-2', childSessionId: 'child-3' });

    const aborts = new Map<string, ReturnType<typeof vi.fn>>();
    for (const record of [running, finished, foreign]) {
      const abort = vi.fn();
      aborts.set(record.id, abort);
      // У завершённого хэндла уже нет (finish снимает), регистрируем заново
      // намеренно: проверяем, что сервис отбирает по статусу, а не по хэндлу.
      service.registerAbort(record.id, abort);
    }

    const stopped = await service.stopBySession('parent-1', 'parent_aborted');

    expect(stopped).toBe(1);
    expect(aborts.get(running.id)).toHaveBeenCalledWith('parent_aborted');
    expect(aborts.get(finished.id)).not.toHaveBeenCalled();
    expect(aborts.get(foreign.id)).not.toHaveBeenCalled();
  });

  it('reason по умолчанию — parent_aborted', async () => {
    const { service } = createService();
    const record = await service.startProcess({ sessionId: 'parent-1', command: 'sleep 1', cwd: '/tmp' });
    const abort = vi.fn();
    service.registerAbort(record.id, abort);

    expect(await service.stopBySession('parent-1')).toBe(1);
    expect(abort).toHaveBeenCalledWith('parent_aborted');
  });

  it('без getChildSessionIds обход ограничен самой сессией', async () => {
    const { service } = createService();
    const childRun = await service.startSubagent({ sessionId: 'child-1', childSessionId: 'grand-1' });
    const abort = vi.fn();
    service.registerAbort(childRun.id, abort);

    expect(await service.stopBySession('parent-1')).toBe(0);
    expect(abort).not.toHaveBeenCalled();
  });

  it('с getChildSessionIds обходит дерево (дети и внуки), чужие ветки не трогает', async () => {
    const tree: Record<string, string[]> = {
      'parent-1': ['child-1', 'child-2'],
      'child-1': ['grand-1'],
    };
    const { service } = createService({
      getChildSessionIds: async (id) => tree[id] ?? [],
    });

    const parentRun = await service.startProcess({ sessionId: 'parent-1', command: 'sleep 1', cwd: '/tmp' });
    const childRun = await service.startSubagent({ sessionId: 'child-1', childSessionId: 'grand-1' });
    const grandRun = await service.startProcess({ sessionId: 'grand-1', command: 'sleep 2', cwd: '/tmp' });
    const strangerRun = await service.startSubagent({ sessionId: 'stranger', childSessionId: 'x' });

    const aborts = new Map<string, ReturnType<typeof vi.fn>>();
    for (const record of [parentRun, childRun, grandRun, strangerRun]) {
      const abort = vi.fn();
      aborts.set(record.id, abort);
      service.registerAbort(record.id, abort);
    }

    expect(await service.stopBySession('parent-1')).toBe(3);
    expect(aborts.get(parentRun.id)).toHaveBeenCalledTimes(1);
    expect(aborts.get(childRun.id)).toHaveBeenCalledTimes(1);
    expect(aborts.get(grandRun.id)).toHaveBeenCalledTimes(1);
    expect(aborts.get(strangerRun.id)).not.toHaveBeenCalled();
  });

  it('цикл parentId не зацикливает обход (seen-guard)', async () => {
    const requested: string[] = [];
    const { service } = createService({
      // A → B → A: повреждённые данные не должны дать бесконечный обход.
      getChildSessionIds: async (id) => {
        requested.push(id);
        return id === 'a' ? ['b'] : id === 'b' ? ['a'] : [];
      },
    });

    expect(await service.stopBySession('a')).toBe(0);
    expect(requested).toEqual(['a', 'b']);
  });

  it('ошибка стора на одной сессии не мешает остальным', async () => {
    const { service, repository } = createService({
      getChildSessionIds: async (id) => (id === 'parent-1' ? ['child-1'] : []),
    });
    const childRun = await service.startSubagent({ sessionId: 'child-1', childSessionId: 'grand-1' });
    const abort = vi.fn();
    service.registerAbort(childRun.id, abort);

    const original = repository.list.bind(repository);
    vi.spyOn(repository, 'list').mockImplementation(async (filter) => {
      if (filter?.sessionId === 'parent-1') throw new Error('boom');
      return original(filter);
    });

    expect(await service.stopBySession('parent-1')).toBe(1);
    expect(abort).toHaveBeenCalledTimes(1);
  });
});

describe('BackgroundRunService — восстановление при старте процесса', () => {
  it('running → orphaned с пометкой interrupted by restart', async () => {
    const { service, repository } = createService();

    const running = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });
    const done = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-2' });
    await service.finish(done.id, { status: 'completed', summary: 'ok' });

    const recovered = await service.recoverOnStart();
    // Контракт — массив переведённых записей (ADR-150 п.3).
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.id).toBe(running.id);
    expect(recovered[0]!.status).toBe('orphaned');
    expect(recovered[0]!.summary).toBe('interrupted by restart');

    const orphan = await repository.get(running.id);
    expect(orphan?.status).toBe('orphaned');
    expect(orphan?.summary).toBe('interrupted by restart');
    expect(orphan?.finishedAt).toBeTruthy();

    // Терминальные записи не тронуты.
    const finished = await repository.get(done.id);
    expect(finished?.status).toBe('completed');
    expect(finished?.summary).toBe('ok');
  });

  it('recoverOnStart идемпотентен', async () => {
    const { service } = createService();
    await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });

    expect(await service.recoverOnStart()).toHaveLength(1);
    expect(await service.recoverOnStart()).toHaveLength(0);
  });
});

describe('BackgroundRunService — retention-очистка', () => {
  it('prune удаляет только терминальные записи старше отсечки', async () => {
    const { service, repository } = createService();

    const oldTerminal = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'old-done' });
    await service.finish(oldTerminal.id, { status: 'completed', summary: 'ok' });
    await repository.save({ ...(await repository.get(oldTerminal.id))!, updatedAt: '2026-01-01T00:00:00.000Z' });

    const freshTerminal = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'fresh-done' });
    await service.finish(freshTerminal.id, { status: 'completed', summary: 'ok' });

    const oldRunning = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'old-running' });
    await repository.save({ ...(await repository.get(oldRunning.id))!, updatedAt: '2026-01-01T00:00:00.000Z' });

    const removed = await service.prune('2026-06-01T00:00:00.000Z');
    expect(removed).toBe(1);

    expect(await repository.get(oldTerminal.id)).toBeNull();
    expect(await repository.get(freshTerminal.id)).not.toBeNull();
    // `running` не терминальный — не удаляется никогда.
    expect(await repository.get(oldRunning.id)).not.toBeNull();
  });

  it('startBackgroundRunPruner чистит по retention при старте', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-20T12:00:00.000Z'));
      const repository = new MemoryBackgroundRunRepository();

      const base = {
        kind: 'subagent' as const,
        sessionId: 'parent-1',
        childSessionId: 'child-1',
        startedAt: '2026-10-01T00:00:00.000Z',
      };
      // Старая терминальная запись — подлежит очистке (retention 7 дней).
      await repository.save({
        ...base,
        id: 'bgr_old',
        status: 'completed',
        updatedAt: '2026-10-01T00:00:00.000Z',
      });
      // Свежая терминальная — сохраняется.
      await repository.save({
        ...base,
        id: 'bgr_fresh',
        status: 'completed',
        updatedAt: '2026-10-19T00:00:00.000Z',
      });
      // Старая нетерминальная — сохраняется.
      await repository.save({
        ...base,
        id: 'bgr_running',
        status: 'running',
        updatedAt: '2026-10-01T00:00:00.000Z',
      });

      const stop = startBackgroundRunPruner(repository, { getRetentionDays: () => 7 });
      // Первый прогон pruner'а — сразу при старте.
      await vi.advanceTimersByTimeAsync(0);

      expect(await repository.get('bgr_old')).toBeNull();
      expect(await repository.get('bgr_fresh')).not.toBeNull();
      expect(await repository.get('bgr_running')).not.toBeNull();

      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('startBackgroundRunPruner при retentionDays <= 0 ничего не чистит', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-20T12:00:00.000Z'));
      const repository = new MemoryBackgroundRunRepository();
      await repository.save({
        id: 'bgr_old',
        kind: 'subagent',
        status: 'completed',
        sessionId: 'parent-1',
        startedAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
      });

      const stop = startBackgroundRunPruner(repository, { getRetentionDays: () => 0 });
      await vi.advanceTimersByTimeAsync(0);

      expect(await repository.get('bgr_old')).not.toBeNull();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('BackgroundRunService — прочее', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('get проксирует чтение записи из порта', async () => {
    const { service } = createService();
    const record = await service.startSubagent({ sessionId: 'parent-1', childSessionId: 'child-1' });

    expect((await service.get(record.id))?.childSessionId).toBe('child-1');
    expect(await service.get('bgr_missing')).toBeNull();
  });

  it('getByProcessId находит запись по proc_…, отсутствующий — null', async () => {
    const { service } = createService();
    const record = await service.startProcess({
      sessionId: 'parent-1',
      command: 'npm test',
      cwd: '/work',
      processId: 'proc_by_id',
    });

    expect((await service.getByProcessId('proc_by_id'))?.id).toBe(record.id);
    expect(await service.getByProcessId('proc_missing')).toBeNull();
    expect(await service.getByProcessId('')).toBeNull();
  });
});

/**
 * ADR-111/ADR-113: матрица доставки результата фонового прогона.
 *
 * | где запущен | идёт ход владельца | куда |
 * | основная/корень | — | владельцу (как раньше) |
 * | дочерняя | да | только владельцу (steer) |
 * | дочерняя | нет | только в корень, компактно (дочернюю не будим) |
 */
describe('BackgroundRunService — ретрансляция из дочерней сессии в корень', () => {
  it('дочерняя без хода → только корень, компактно (без tail при completed)', async () => {
    const { service, notifications } = createService({
      resolveRootSessionId: async (sid) =>
        sid === 'child-1' ? { id: 'root-1', title: 'Корень' } : { id: sid },
      isTurnActive: async () => false,
    });

    const record = await service.startProcess({
      sessionId: 'child-1',
      command: 'npm test',
      cwd: '/work',
    });
    await service.finish(record.id, { status: 'completed', summary: '5 passed', exitCode: 0 });

    // Только в корень — дочернюю не будим.
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sessionId).toBe('root-1');
    const message = notifications[0]!.message;
    expect(message.metadata).toMatchObject({
      type: 'background_run_result',
      relayed: true,
      relayed_from_session_id: 'child-1',
      relayed_from_title: 'Корень',
      background_run_id: record.id,
      state: 'completed',
      command: 'npm test',
    });
    expect(message.content).toContain('started_in="child-1"');
    expect(message.content).toContain('started_in_title="Корень"');
    expect(message.content).toContain(`background_run_id="${record.id}"`);
    // Успех — без хвоста лога.
    expect(message.content).not.toContain('<tail>');
    expect(message.content).not.toContain('5 passed');
    // Нет и обычного хвоста процесса как тела.
    expect(message.content).not.toContain('<summary>');
  });

  it('дочерняя без хода, failed → хвост лога есть', async () => {
    const { service, notifications } = createService({
      resolveRootSessionId: async () => ({ id: 'root-1', title: 'Корень' }),
      isTurnActive: async () => false,
    });

    const record = await service.startProcess({ sessionId: 'child-1', command: 'npm test', cwd: '/work' });
    await service.finish(record.id, { status: 'failed', summary: 'boom: 1 failed', exitCode: 1 });

    const message = notifications[0]!.message;
    expect(notifications[0]!.sessionId).toBe('root-1');
    expect(message.metadata?.state).toBe('failed');
    expect(message.content).toContain('state="failed"');
    expect(message.content).toContain('exit="1"');
    expect(message.content).toContain('<tail>');
    expect(message.content).toContain('boom: 1 failed');
  });

  it('дочерняя с активным ходом → только владельцу, ретрансляции нет', async () => {
    const { service, notifications } = createService({
      resolveRootSessionId: async () => ({ id: 'root-1', title: 'Корень' }),
      isTurnActive: async () => true,
    });

    const record = await service.startProcess({ sessionId: 'child-1', command: 'npm test', cwd: '/work' });
    await service.finish(record.id, { status: 'completed', summary: '5 passed' });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sessionId).toBe('child-1');
    expect(notifications[0]!.message.metadata?.relayed).toBeUndefined();
    // Обычный формат сохранён (хвост — тело процесса).
    expect(notifications[0]!.message.content).toContain('5 passed');
    expect(notifications[0]!.message.content).not.toContain('started_in=');
  });

  it('прогон в корне → владельцу, как раньше', async () => {
    const { service, notifications } = createService({
      resolveRootSessionId: async () => ({ id: 'root-1', title: 'Корень' }),
      isTurnActive: async () => false,
    });

    const record = await service.startProcess({ sessionId: 'root-1', command: 'npm test', cwd: '/work' });
    await service.finish(record.id, { status: 'completed', summary: '5 passed' });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sessionId).toBe('root-1');
    expect(notifications[0]!.message.metadata?.relayed).toBeUndefined();
  });

  it('субагент из дочерней без хода → в корень, summary целиком, started_in указан', async () => {
    const { service, notifications } = createService({
      resolveRootSessionId: async () => ({ id: 'root-1', title: 'Корень' }),
      isTurnActive: async () => false,
    });

    const record = await service.startSubagent({
      sessionId: 'child-1',
      childSessionId: 'grandchild-1',
      agentRole: 'researcher',
      description: 'собрать факты',
    });
    await service.finish(record.id, { status: 'completed', summary: 'факты собраны' });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sessionId).toBe('root-1');
    const message = notifications[0]!.message;
    expect(message.metadata).toMatchObject({
      relayed: true,
      relayed_from_session_id: 'child-1',
      relayed_from_title: 'Корень',
      relayed_agent_role: 'researcher',
      child_session_id: 'grandchild-1',
    });
    expect(message.content).toContain('<subagent ');
    expect(message.content).toContain('started_in="child-1"');
    expect(message.content).toContain('agent="researcher"');
    // Итог саб-агента — целиком (не лог), конверт <summary> закрыт.
    expect(message.content).toContain('факты собраны');
    expect(message.content).toContain('</summary>');
  });

  it('резолв корня упал → доставка владельцу (fail-safe) + warn', async () => {
    const warn = vi.fn();
    const { service, notifications } = createService({
      resolveRootSessionId: async () => { throw new Error('store down'); },
      isTurnActive: async () => false,
      logger: { warn },
    });

    const record = await service.startProcess({ sessionId: 'child-1', command: 'npm test', cwd: '/work' });
    await service.finish(record.id, { status: 'completed', summary: '5 passed' });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sessionId).toBe('child-1');
    expect(notifications[0]!.message.metadata?.relayed).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('resolveRootSessionId не задан → поведение прежнее (владельцу)', async () => {
    const { service, notifications } = createService({ isTurnActive: async () => false });

    const record = await service.startProcess({ sessionId: 'child-1', command: 'npm test', cwd: '/work' });
    await service.finish(record.id, { status: 'completed', summary: '5 passed' });

    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sessionId).toBe('child-1');
    expect(notifications[0]!.message.metadata?.relayed).toBeUndefined();
  });
});

describe('BackgroundRunService — живой резолвер лимитов (getLimits)', () => {
  it('лимит читается на каждый запуск: N+1-й прогон отклоняется без рестарта', async () => {
    const repository = new MemoryBackgroundRunRepository();
    const eventBus = new EventBus();
    let counter = 0;
    let maxRuns = 1;
    const service = new BackgroundRunService({
      repository,
      eventBus,
      // Снимок конструктора — «без лимита»; действует живой резолвер.
      limits: { maxSubagentsPerSession: 0, maxProcessesPerSession: 0, maxRunsPerSession: 0 },
      getLimits: () => ({
        maxSubagentsPerSession: 0,
        maxProcessesPerSession: 0,
        maxRunsPerSession: maxRuns,
      }),
      generateId: () => `id-${++counter}`,
    });

    await service.startSubagent({ sessionId: 's1', childSessionId: 'c1' });
    await expect(
      service.startSubagent({ sessionId: 's1', childSessionId: 'c2' }),
    ).rejects.toBeInstanceOf(BackgroundLimitExceededError);

    // Изменение резолвера (как `PUT /api/v2/settings/background`) действует
    // на следующий запуск — рестарт не нужен.
    maxRuns = 2;
    await expect(
      service.startSubagent({ sessionId: 's1', childSessionId: 'c3' }),
    ).resolves.toMatchObject({ kind: 'subagent' });
  });
});
