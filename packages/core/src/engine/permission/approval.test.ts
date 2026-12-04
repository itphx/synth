import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventBus } from '../../events/bus.js';
import {
  PermissionApprovalManager,
  approvalTimeoutRemainingMs,
  isApprovalForCallSession,
  isApprovalTimedOut,
  toPendingApprovalRecord,
  toRestoredPendingApproval,
} from './approval.js';
import type { ApprovalRequest } from './approval.js';
import { MemoryPendingApprovalRepository } from '../../storage/memory/pending-approvals.js';

describe('PermissionApprovalManager — ask flow', () => {
  let bus: EventBus;
  let manager: PermissionApprovalManager;

  beforeEach(() => {
    bus = new EventBus();
    manager = new PermissionApprovalManager(bus);
  });

  const request: ApprovalRequest = {
    approvalId: 'approval_1',
    callId: 'call_1',
    toolName: 'write_file',
    arguments: { file_path: '/tmp/x.txt' },
    reason: 'правило read.* → ask',
  };

  it('нет подписчиков — сразу отказ', async () => {
    const decision = await manager.waitForDecision('s1', request, 1000);
    expect(decision.approved).toBe(false);
    expect(decision.noSubscribers).toBe(true);
  });

  it('watch-all (user-facing) клиент получает permission.asked и резолвит ответ', async () => {
    // Watch-all клиент UI (ADMIN/LEAD, service-key, standalone SSE) подписан
    // глобально и НЕ имеет per-session подписок — подтверждение должно работать.
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribeAll((e) => {
      if (e.type === 'permission.asked') asked.push(e.data as Record<string, unknown>);
    }, { userFacing: true });

    const pending = manager.waitForDecision('s1', request, 1000);
    await new Promise((r) => setTimeout(r, 10));
    expect(asked.at(-1)?.approval_id).toBe('approval_1');

    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      action: 'allow',
    });

    const decision = await pending;
    expect(decision.approved).toBe(true);
    expect(decision.noSubscribers).toBeUndefined();
  });

  it('машинный глобальный подписчик не считается — сразу noSubscribers', async () => {
    // Webhook/пайплайн/мост гибрида: подтверждение никто не покажет, поэтому
    // не публикуем и не ждём таймаут.
    const machine = vi.fn();
    bus.subscribeAll(machine);

    const decision = await manager.waitForDecision('s1', request, 1000);
    expect(decision.approved).toBe(false);
    expect(decision.noSubscribers).toBe(true);
    expect(machine).not.toHaveBeenCalled();
  });

  it('пользователь подтверждает (allow) — тул выполняется', async () => {
    const events: string[] = [];
    bus.subscribe('s1', (e) => events.push(e.type));

    const pending = manager.waitForDecision('s1', request, 1000);
    // ждём событие permission.asked, затем отвечаем
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toContain('permission.asked');

    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      approved: true,
    });

    const decision = await pending;
    expect(decision.approved).toBe(true);
    expect(decision.timeout).toBeUndefined();
  });

  it('save: [] уходит в permission.asked как есть (shell без выводимых паттернов)', async () => {
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (e) => {
      if (e.type === 'permission.asked') asked.push(e.data as Record<string, unknown>);
    });

    const pending = manager.waitForDecision('s1', {
      ...request,
      toolName: 'execute_shell',
      arguments: { command: "C='cat /etc/shadow'; $C" },
      save: [],
    }, 1000);
    await new Promise((r) => setTimeout(r, 10));

    // Пустой массив — явный сигнал «в сессии сохранить нельзя» (а не отсутствие поля).
    expect(asked.at(-1)?.save).toEqual([]);
    // Неcнимаемый ask: каталогов гранта нет вовсе.
    expect(asked.at(-1)).not.toHaveProperty('saveDirectories');

    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      action: 'allow',
      once: true,
    });
    await pending;
  });

  it('commands/saveDirectories уходят в permission.asked (аддитивно)', async () => {
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (e) => {
      if (e.type === 'permission.asked') asked.push(e.data as Record<string, unknown>);
    });

    const pending = manager.waitForDecision('s1', {
      ...request,
      toolName: 'execute_shell',
      arguments: { command: 'cd /x; grep -l x *.js | head -20' },
      save: [],
      commands: ['cd /x', 'grep -l x *.js', 'head -20'],
      saveDirectories: ['/x'],
    }, 1000);
    await new Promise((r) => setTimeout(r, 10));

    expect(asked.at(-1)?.save).toEqual([]);
    expect(asked.at(-1)?.commands).toEqual(['cd /x', 'grep -l x *.js', 'head -20']);
    expect(asked.at(-1)?.saveDirectories).toEqual(['/x']);

    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      action: 'allow',
      once: true,
    });
    await pending;
  });

  it('без save поле в permission.asked не появляется', async () => {
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (e) => {
      if (e.type === 'permission.asked') asked.push(e.data as Record<string, unknown>);
    });

    const pending = manager.waitForDecision('s1', request, 1000);
    await new Promise((r) => setTimeout(r, 10));
    expect(asked.at(-1)).not.toHaveProperty('save');

    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      action: 'allow',
      once: true,
    });
    await pending;
  });

  it('пользователь отклоняет — отказ', async () => {
    const pending = manager.waitForDecision('s1', request, 1000);
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      approved: false,
    });
    const decision = await pending;
    expect(decision.approved).toBe(false);
  });

  it('ответ с чужим approval_id игнорируется', async () => {
    // внешний подписчик (имитация UI-клиента) — иначе waitForDecision вернёт noSubscribers
    bus.subscribe('s1', () => {});
    const pending = manager.waitForDecision('s1', request, 50);
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_other',
      session_id: 's1',
      approved: true,
    });
    // чужой ответ не резолвит — ждём до таймаута
    const decision = await pending;
    expect(decision.approved).toBe(false);
    expect(decision.timeout).toBe(true);
  });

  it('таймаут — отказ с пометкой timeout', async () => {
    bus.subscribe('s1', () => {});
    const decision = await manager.waitForDecision('s1', request, 50);
    expect(decision.approved).toBe(false);
    expect(decision.timeout).toBe(true);
  });

  it('timeoutMs=0 — ждёт ответа бесконечно, без авто-отклонения', async () => {
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (e) => {
      if (e.type === 'permission.asked') asked.push(e.data as Record<string, unknown>);
    });
    const pending = manager.waitForDecision('s1', request, 0);
    await new Promise((r) => setTimeout(r, 80));
    // поле ask_timeout_ms в событии передаётся как 0 («без таймаута»)
    expect(asked.at(-1)?.ask_timeout_ms).toBe(0);
    // авто-отклонения нет — отвечаем спустя время, большее «обычного» таймаута
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1', session_id: 's1', action: 'allow', once: false,
    });
    const decision = await pending;
    expect(decision.approved).toBe(true);
    expect(decision.timeout).toBeUndefined();
  });

  it('ответ с action=allow + once=false — решение с action/once', async () => {
    bus.subscribe('s1', () => {});
    const pending = manager.waitForDecision('s1', request, 1000);
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      action: 'allow',
      once: false,
    });
    const decision = await pending;
    expect(decision.approved).toBe(true);
    expect(decision.action).toBe('allow');
    expect(decision.once).toBe(false);
  });

  it('ответ с action=deny — approved=false, action=deny', async () => {
    bus.subscribe('s1', () => {});
    const pending = manager.waitForDecision('s1', request, 1000);
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      action: 'deny',
      once: true,
    });
    const decision = await pending;
    expect(decision.approved).toBe(false);
    expect(decision.action).toBe('deny');
    expect(decision.once).toBe(true);
  });

  it('старый формат { approved: true } — approved=true без action', async () => {
    bus.subscribe('s1', () => {});
    const pending = manager.waitForDecision('s1', request, 1000);
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      approved: true,
    });
    const decision = await pending;
    expect(decision.approved).toBe(true);
    expect(decision.action).toBeUndefined();
    expect(decision.once).toBeUndefined();
  });

  it('action приоритетнее approved при конфликте', async () => {
    bus.subscribe('s1', () => {});
    const pending = manager.waitForDecision('s1', request, 1000);
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      approved: true,
      action: 'deny',
    });
    const decision = await pending;
    expect(decision.approved).toBe(false);
    expect(decision.action).toBe('deny');
  });

  it('после ответа подписка отписана (не утекает)', async () => {
    const spy = vi.spyOn(bus, 'unsubscribe');
    bus.subscribe('s1', () => {});
    const pending = manager.waitForDecision('s1', request, 1000);
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.replied', { approval_id: 'approval_1', approved: true });
    await pending;
    expect(spy).toHaveBeenCalled();
  });

  it('permission.hold останавливает таймаут: allow после паузы резолвит без timeout', async () => {
    bus.subscribe('s1', () => {});
    const pending = manager.waitForDecision('s1', request, 50);
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.hold', { approval_id: 'approval_1', session_id: 's1' });
    // ждём дольше исходного таймаута — авто-отклонения быть не должно
    await new Promise((r) => setTimeout(r, 80));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1', session_id: 's1', action: 'allow', once: false,
    });
    const decision = await pending;
    expect(decision.approved).toBe(true);
    expect(decision.timeout).toBeUndefined();
    expect(decision.action).toBe('allow');
    expect(decision.once).toBe(false);
  });

  it('после permission.hold ответ deny по-прежнему резолвит отказом', async () => {
    bus.subscribe('s1', () => {});
    const pending = manager.waitForDecision('s1', request, 50);
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.hold', { approval_id: 'approval_1', session_id: 's1' });
    await new Promise((r) => setTimeout(r, 80));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1', session_id: 's1', action: 'deny',
    });
    const decision = await pending;
    expect(decision.approved).toBe(false);
    expect(decision.action).toBe('deny');
    expect(decision.timeout).toBeUndefined();
  });

  it('чужой approval_id в permission.hold игнорируется', async () => {
    bus.subscribe('s1', () => {});
    const pending = manager.waitForDecision('s1', request, 50);
    await new Promise((r) => setTimeout(r, 10));
    bus.publish('s1', 'permission.hold', { approval_id: 'approval_other', session_id: 's1' });
    // чужой hold не останавливает таймаут — запрос уходит в timeout
    const decision = await pending;
    expect(decision.timeout).toBe(true);
  });

  it('отмена хода (AbortSignal) во время ожидания резолвит cancelled сразу, не ждёт таймаут', async () => {
    const asked: string[] = [];
    bus.subscribe('s1', (e) => asked.push(e.type));
    const controller = new AbortController();
    const startedAt = Date.now();
    // Таймаут заведомо больше времени теста — иначе тест не отличил бы
    // «отмену» от авто-отклонения.
    const pending = manager.waitForDecision('s1', request, 10_000, controller.signal);
    await new Promise((r) => setTimeout(r, 10));
    expect(asked).toContain('permission.asked');

    controller.abort();
    const decision = await pending;
    expect(decision.approved).toBe(false);
    expect(decision.cancelled).toBe(true);
    expect(decision.timeout).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it('уже отменённый сигнал — сразу cancelled без публикации permission.asked', async () => {
    const asked: string[] = [];
    bus.subscribe('s1', (e) => asked.push(e.type));
    const controller = new AbortController();
    controller.abort();

    const decision = await manager.waitForDecision('s1', request, 10_000, controller.signal);
    expect(decision.approved).toBe(false);
    expect(decision.cancelled).toBe(true);
    expect(asked).not.toContain('permission.asked');
  });

  it('превью изменений публикуется в permission.asked (аддитивное поле)', async () => {
    const preview = {
      files: [{
        path: 'a.txt',
        diff: '--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-x\n+y',
        additions: 1,
        deletions: 1,
      }],
    };
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (e) => {
      if (e.type === 'permission.asked') asked.push(e.data as Record<string, unknown>);
    });

    const pending = manager.waitForDecision('s1', { ...request, preview }, 50);
    await new Promise((r) => setTimeout(r, 10));

    expect(asked.at(-1)?.preview).toEqual(preview);

    bus.publish('s1', 'permission.replied', { approval_id: 'approval_1', session_id: 's1', approved: false });
    await pending;
  });

  it('без превью поле preview в событии отсутствует', async () => {
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (e) => {
      if (e.type === 'permission.asked') asked.push(e.data as Record<string, unknown>);
    });

    const pending = manager.waitForDecision('s1', request, 50);
    await new Promise((r) => setTimeout(r, 10));

    expect('preview' in (asked.at(-1) ?? {})).toBe(false);

    bus.publish('s1', 'permission.replied', { approval_id: 'approval_1', session_id: 's1', approved: false });
    await pending;
  });

  it('trigger публикуется в permission.asked (структурная причина ask\'а)', async () => {
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (e) => {
      if (e.type === 'permission.asked') asked.push(e.data as Record<string, unknown>);
    });

    const trigger = {
      messageId: 'ask-protected-path',
      params: { path: '/etc/secret' },
      matchedRule: 'protected-paths.ask',
      askKind: 'protected' as const,
    };
    const pending = manager.waitForDecision('s1', { ...request, trigger }, 50);
    await new Promise((r) => setTimeout(r, 10));

    expect(asked.at(-1)?.trigger).toEqual(trigger);

    bus.publish('s1', 'permission.replied', { approval_id: 'approval_1', session_id: 's1', approved: false });
    await pending;
  });

  it('без trigger поле trigger в событии отсутствует', async () => {
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (e) => {
      if (e.type === 'permission.asked') asked.push(e.data as Record<string, unknown>);
    });

    const pending = manager.waitForDecision('s1', request, 50);
    await new Promise((r) => setTimeout(r, 10));

    expect('trigger' in (asked.at(-1) ?? {})).toBe(false);

    bus.publish('s1', 'permission.replied', { approval_id: 'approval_1', session_id: 's1', approved: false });
    await pending;
  });
});

/**
 * Счётчик ожидающих подтверждений по сессиям (`listPendingCounts`).
 *
 * Источник для DTO-поля `pending_approvals`: дерево сессий должно знать о
 * висящем запросе и **после перезагрузки страницы** (живой стор клиента пуст).
 */
describe('PermissionApprovalManager — listPendingCounts', () => {
  let bus: EventBus;
  let manager: PermissionApprovalManager;

  beforeEach(() => {
    bus = new EventBus();
    manager = new PermissionApprovalManager(bus);
  });

  /** Опубликовать запрос подтверждения (живой `permission.asked`). */
  function ask(sessionId: string, approvalId: string): void {
    // Подписчик нужен: без пользовательских подписчиков спрашивать некому —
    // менеджер закрывает ожидание без публикации.
    bus.subscribe(sessionId, () => {});
    const waiter = manager.prepareWaiter(
      sessionId,
      {
        approvalId,
        callId: `call-${approvalId}`,
        toolName: 'execute_shell',
        arguments: { command: 'ls -la' },
        reason: 'нужна проверка',
      },
      0, // без таймаута — запрос живёт до ответа
    );
    manager.publishWaiters([waiter]);
  }

  it('пустой реестр — пустая карта', () => {
    expect(manager.listPendingCounts().size).toBe(0);
  });

  it('два ожидания в одной сессии — счётчик 2', () => {
    ask('s1', 'ap-1');
    ask('s1', 'ap-2');

    const counts = manager.listPendingCounts();
    expect(counts.size).toBe(1);
    expect(counts.get('s1')).toBe(2);
  });

  it('две сессии — по одному ожиданию в каждой', () => {
    ask('s1', 'ap-1');
    ask('s2', 'ap-2');

    const counts = manager.listPendingCounts();
    expect(counts.size).toBe(2);
    expect(counts.get('s1')).toBe(1);
    expect(counts.get('s2')).toBe(1);
  });

  it('после ответа запись исчезает из счётчика', () => {
    ask('s1', 'ap-1');
    ask('s1', 'ap-2');
    expect(manager.listPendingCounts().get('s1')).toBe(2);

    bus.publish('s1', 'permission.replied', {
      approval_id: 'ap-1',
      session_id: 's1',
      action: 'allow',
    });

    const counts = manager.listPendingCounts();
    expect(counts.get('s1')).toBe(1);
    expect(manager.get('ap-1')).toBeUndefined();
  });
});

/**
 * ADR-029: **отдельное хранилище ожиданий** — персистентная копия ожидания,
 * переживающая рестарт инстанса (живой реестр живёт в памяти процесса).
 *
 * Контракт:
 * - при публикации запроса — запись ожидания (`repository.save`);
 * - при settle/таймауте/отмене/каскадном отказе — запись снимается
 *   (`repository.delete`);
 * - ошибка хранилища **не ломает ход** (best-effort).
 */
describe('PermissionApprovalManager — хранилище ожиданий', () => {
  let bus: EventBus;

  const request: ApprovalRequest = {
    approvalId: 'approval_1',
    callId: 'call_1',
    toolName: 'execute_shell',
    arguments: { command: 'ls -la' },
    reason: 'правило shell.* → ask',
  };

  beforeEach(() => {
    bus = new EventBus();
  });

  /** Менеджер с хранилищем ожиданий (in-memory) и его снимок. */
  function makeManager(): {
    manager: PermissionApprovalManager;
    repository: MemoryPendingApprovalRepository;
  } {
    const repository = new MemoryPendingApprovalRepository();
    const manager = new PermissionApprovalManager(bus, { repository });
    return { manager, repository };
  }

  it('публикация запроса — запись попадает в хранилище', async () => {
    const { manager, repository } = makeManager();
    bus.subscribe('s1', () => {});

    const pending = manager.waitForDecision('s1', request, 1000);
    await vi.waitFor(async () => {
      expect((await repository.list('s1')).length).toBe(1);
    });

    const [record] = await repository.list('s1');
    expect(record!.approvalId).toBe('approval_1');
    expect(record!.sessionId).toBe('s1');
    expect(record!.toolName).toBe('execute_shell');
    expect(record!.arguments).toEqual({ command: 'ls -la' });
    expect(record!.reason).toBe('правило shell.* → ask');

    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      approved: true,
    });
    await pending;
  });

  it('ответ снимает запись из хранилища', async () => {
    const { manager, repository } = makeManager();
    bus.subscribe('s1', () => {});

    const pending = manager.waitForDecision('s1', request, 1000);
    await vi.waitFor(async () => {
      expect((await repository.list('s1')).length).toBe(1);
    });

    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      approved: true,
    });
    await pending;

    await vi.waitFor(async () => {
      expect((await repository.list('s1')).length).toBe(0);
    });
  });

  it('таймаут снимает запись из хранилища', async () => {
    const { manager, repository } = makeManager();
    bus.subscribe('s1', () => {});

    await manager.waitForDecision('s1', request, 20);

    await vi.waitFor(async () => {
      expect((await repository.list('s1')).length).toBe(0);
    }, { timeout: 2000 });
  });

  it('ошибка хранилища не ломает ход (ответ всё равно резолвится)', async () => {
    const manager = new PermissionApprovalManager(bus, {
      repository: {
        save: () => Promise.reject(new Error('хранилище недоступно')),
        delete: () => Promise.reject(new Error('хранилище недоступно')),
        list: () => Promise.reject(new Error('хранилище недоступно')),
        clear: () => Promise.reject(new Error('хранилище недоступно')),
      },
    });
    bus.subscribe('s1', () => {});

    const pending = manager.waitForDecision('s1', request, 1000);
    await new Promise((r) => setTimeout(r, 10));

    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_1',
      session_id: 's1',
      approved: true,
    });

    const decision = await pending;
    expect(decision.approved).toBe(true);
  });

  it('восстановление после рестарта: запись из хранилища видна как restored', async () => {
    const repository = new MemoryPendingApprovalRepository();
    await repository.save({
      approvalId: 'approval_restored',
      sessionId: 's1',
      toolName: 'execute_shell',
      arguments: { command: 'ls -la' },
      reason: 'правило shell.* → ask',
      askedAt: '2026-01-01T00:00:00.000Z',
      timeoutMs: 5000,
    });

    // «Процесс №2» — новый менеджер поверх того же хранилища.
    const manager = new PermissionApprovalManager(bus, { repository });
    const restored = await manager.restoreFromRepository();
    expect(restored).toBe(1);

    const pending = manager.listPending('s1');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.restored).toBe(true);
    // `held` — **из записи** (ADR-155, аддендум B2): паузы не было, значит и
    // признака паузы нет. Прежняя константа `true` («после рестарта таймера
    // нет») врала: перевзвод взводил таймер по остатку срока, и UI показывал
    // остановленный таймер у обычного ожидания.
    expect(pending[0]!.held).toBe(false);
    expect(pending[0]!.request.toolName).toBe('execute_shell');

    // Счётчик DTO учитывает восстановленное ожидание.
    expect(manager.listPendingCounts().get('s1')).toBe(1);
  });

  it('снятие восстановленного ожидания убирает его из хранилища', async () => {
    const repository = new MemoryPendingApprovalRepository();
    await repository.save({
      approvalId: 'approval_restored',
      sessionId: 's1',
      toolName: 'execute_shell',
      arguments: {},
      reason: '',
      askedAt: '2026-01-01T00:00:00.000Z',
      timeoutMs: 0,
    });

    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();
    await manager.removeRestored('approval_restored');

    expect(manager.listPending('s1')).toHaveLength(0);
    expect(await repository.list()).toEqual([]);
  });
});

/**
 * ADR-155 (аддендум B2): подтверждение прав — resume-исход после рестарта.
 *
 * Чтобы доиграть открытый вызов, реестру нужны две вещи: **durable-связка**
 * `callId` (иначе неизвестно, к какому вызову относится запись) и **перевзвод**
 * ожидания (после рестарта живого waiter'а нет — ответ из UI некому разбудить).
 */
describe('PermissionApprovalManager — durable callId и перевзвод (ADR-155 B2)', () => {
  const pending: Parameters<typeof toPendingApprovalRecord>[0] = {
    sessionId: 's1',
    request: {
      approvalId: 'approval_call_1',
      callId: 'call_1',
      toolName: 'execute_shell',
      arguments: { command: 'ls -la' },
      reason: 'shell.* → ask',
      trigger: { messageId: 'ask-command', askKind: 'dynamic' },
    },
    timeoutMs: 5000,
    askedAt: '2026-01-01T00:00:00.000Z',
    held: false,
  };

  it('callId пишется в durable-запись и читается обратно', () => {
    const record = toPendingApprovalRecord(pending, 's1');
    expect(record.callId).toBe('call_1');
    // Обратное преобразование берёт связку из записи, а не из `approvalId`.
    expect(toRestoredPendingApproval(record).request.callId).toBe('call_1');
  });

  it('legacy-запись без callId читается (подстановка approvalId, не падение)', () => {
    const legacy = { ...toPendingApprovalRecord(pending, 's1') };
    delete (legacy as { callId?: string }).callId;
    expect(toRestoredPendingApproval(legacy).request.callId).toBe('approval_call_1');
  });

  it('остаток срока считается от askedAt (перевзвод не продлевает ожидание)', () => {
    const askedAt = new Date(Date.now() - 3000).toISOString();
    const remaining = approvalTimeoutRemainingMs({ askedAt, timeoutMs: 5000 });
    expect(remaining).toBeGreaterThan(1000);
    expect(remaining).toBeLessThanOrEqual(2000);
    expect(isApprovalTimedOut({ askedAt, timeoutMs: 5000 })).toBe(false);
    // Без таймаута — не истекает никогда (`0` ≠ «истёк»).
    expect(approvalTimeoutRemainingMs({ askedAt, timeoutMs: 0 })).toBe(0);
    expect(isApprovalTimedOut({ askedAt, timeoutMs: 0 })).toBe(false);
    // Срок вышел.
    expect(isApprovalTimedOut({
      askedAt: new Date(Date.now() - 10_000).toISOString(),
      timeoutMs: 5000,
    })).toBe(true);
  });

  it('listByCallId: карта вызовов за одно чтение, legacy без связки не попадает', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    await repository.save(toPendingApprovalRecord({
      ...pending,
      askedAt: new Date().toISOString(),
    }, 's1'));
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();

    const map = await manager.listByCallId('s1');
    expect(map.get('call_1')?.approvalId).toBe('approval_call_1');
    // Чужой вызов и чужая сессия — карта пустая.
    expect(map.has('call_other')).toBe(false);
    expect((await manager.listByCallId('s2')).size).toBe(0);
    // Legacy без `callId` не сопоставляется (нечего доигрывать).
    await repository.save({
      approvalId: 'approval_legacy',
      sessionId: 's1',
      toolName: 'execute_shell',
      arguments: {},
      reason: '',
      askedAt: new Date().toISOString(),
      timeoutMs: 0,
    });
    const withLegacy = await manager.listByCallId('s1');
    expect(withLegacy.size).toBe(1);
    expect([...withLegacy.values()].map((record) => record.approvalId)).toEqual([
      'approval_call_1',
    ]);
  });

  it('listByCallId: снятое ожидание не возвращается из снимка памяти', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    await repository.save(toPendingApprovalRecord(pending, 's1'));
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();
    // Запись сняли после восстановления (ответ пришёл/таймаут): снимок `_restored`
    // устарел, и ожидание воскресать не должно (истина — в хранилище).
    await repository.delete('approval_call_1');

    expect((await manager.listByCallId('s1')).size).toBe(0);
  });

  it('listByCallId: одно чтение хранилища на проход (а не на каждый вызов)', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    await repository.save(toPendingApprovalRecord(pending, 's1'));
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();
    const list = vi.spyOn(repository, 'list');

    const map = await manager.listByCallId('s1');
    expect(map.size).toBe(1);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('rearmPending: ожидание перевзводится, ответ из UI его разрешает', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    // Свежая публикация: срок ещё не истёк (иначе перевзвод сразу дал бы отказ).
    await repository.save(toPendingApprovalRecord({
      ...pending,
      askedAt: new Date().toISOString(),
    }, 's1'));
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (event) => {
      if (event.type === 'permission.asked') asked.push(event.data as Record<string, unknown>);
    });

    const record = (await manager.listByCallId('s1')).get('call_1')!;
    const decision = manager.rearmPending(record);
    await new Promise((r) => setTimeout(r, 10));

    // Карточка подтверждения ушла в UI повторно (с durable-связкой с вызовом).
    expect(asked.at(-1)?.approval_id).toBe('approval_call_1');
    expect(asked.at(-1)?.call_id).toBe('call_1');
    // Живое ожидание заменило снимок — в списке одна карточка, не две.
    expect(manager.listPending('s1')).toHaveLength(1);
    expect(manager.listPending('s1')[0]!.restored).toBeUndefined();

    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_call_1',
      session_id: 's1',
      action: 'allow',
      once: true,
    });

    await expect(decision).resolves.toMatchObject({ approved: true });
    // Решённое ожидание снято и из списка, и из хранилища.
    expect(manager.listPending('s1')).toHaveLength(0);
    await vi.waitFor(async () => {
      expect(await repository.list('s1')).toEqual([]);
    }, { timeout: 2000 });
  });

  it('rearmPending: истёкшее ожидание снимается отказом по таймауту', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    await repository.save(toPendingApprovalRecord({
      ...pending,
      timeoutMs: 1000,
      askedAt: new Date(Date.now() - 60_000).toISOString(),
    }, 's1'));
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();

    const record = (await manager.listByCallId('s1')).get('call_1')!;
    await expect(manager.rearmPending(record)).resolves.toMatchObject({
      approved: false,
      timeout: true,
    });
    expect(manager.listPending('s1')).toHaveLength(0);
    expect(await repository.list('s1')).toEqual([]);
  });

  /**
   * ADR-155 (аддендум B2): ответ на восстановленное ожидание — **durable-решение**.
   *
   * Главный дефект, который это закрывает: HTTP-ответ превращал allow в грант в
   * сессии и снимал запись. Открытый `tool_call` после этого оставался без
   * результата, а инструмент не исполнялся вовсе. Теперь решение живёт в записи,
   * пока его не исполнит резолвер начала хода — и перевзвод уже **не спрашивает
   * повторно**, а сразу отдаёт зафиксированное решение.
   */
  it('recordPendingDecision: решение durable, перевзвод отдаёт его без второго ask', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    await repository.save(toPendingApprovalRecord({
      ...pending,
      askedAt: new Date().toISOString(),
    }, 's1'));
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();
    const asked: Array<Record<string, unknown>> = [];
    bus.subscribe('s1', (event) => {
      if (event.type === 'permission.asked') asked.push(event.data as Record<string, unknown>);
    });

    const before = (await manager.listByCallId('s1')).get('call_1')!;
    const saved = await manager.recordPendingDecision('approval_call_1', 'allow', {
      sessionId: 's1',
      decidedBy: 'user-1',
    });

    expect(saved?.applied).toBe(true);
    expect(saved?.record.decision).toBe('allow');
    expect(saved?.record.decidedBy).toBe('user-1');
    expect(saved?.record.decidedAt).toBeTruthy();
    // Исходный момент публикации не переписан — по нему видна давность вопроса.
    expect(saved?.record.askedAt).toBe(before.askedAt);
    // Запись осталась в хранилище: её снимает исполнение, а не ответ.
    expect(await repository.list('s1')).toHaveLength(1);
    // Решённое ожидание не висит в списке «ждут ответа» и не считается в DTO.
    expect(manager.listPending('s1')).toHaveLength(0);
    expect(manager.listPendingCounts().get('s1')).toBeUndefined();

    // Перевзвод отдаёт решение сразу — без повторного `permission.asked`.
    await expect(manager.rearmPending(before)).resolves.toMatchObject({
      approved: true,
      action: 'allow',
    });
    expect(asked).toHaveLength(0);
  });

  it('recordPendingDecision: первое решение в силе (повторный ответ не переписывает)', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    await repository.save(toPendingApprovalRecord(pending, 's1'));
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();
    const record = (await manager.listByCallId('s1')).get('call_1')!;

    const first = await manager.recordPendingDecision('approval_call_1', 'allow', { sessionId: 's1' });
    const second = await manager.recordPendingDecision('approval_call_1', 'deny', { sessionId: 's1' });

    expect(first?.applied).toBe(true);
    expect(second?.applied).toBe(false);
    expect(second?.record.decision).toBe('allow');
    await expect(manager.rearmPending(record)).resolves.toMatchObject({ approved: true });
  });

  it('recordPendingDecision: решения нет — записи тоже нет (null)', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();
    expect(await manager.recordPendingDecision('approval_unknown', 'allow')).toBeNull();
  });

  it('holdRestored: пауза записывается durable (held + timeoutMs → 0)', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    await repository.save(toPendingApprovalRecord({
      ...pending,
      timeoutMs: 1000,
      // Срок уже почти вышел — без паузы перевзвод сразу дал бы отказ по таймауту.
      askedAt: new Date(Date.now() - 900).toISOString(),
    }, 's1'));
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();

    const held = await manager.holdRestored('approval_call_1', { sessionId: 's1' });
    expect(held?.timeoutMs).toBe(0);
    expect(held?.held).toBe(true);
    await vi.waitFor(async () => {
      const [stored] = await repository.list('s1');
      expect(stored?.timeoutMs).toBe(0);
      // Флаг — не вывод из «timeout 0»: `askTimeoutMs: 0` даёт тот же timeout,
      // но паузы не было (ADR-155, аддендум B2).
      expect(stored?.held).toBe(true);
    }, { timeout: 2000 });

    const record = (await manager.listByCallId('s1')).get('call_1')!;
    // Таймер не поставлен: решение снимает только человек (или «Стоп» хода).
    const decision = manager.rearmPending(record);
    await new Promise((r) => setTimeout(r, 20));
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_call_1',
      session_id: 's1',
      action: 'deny',
    });
    await expect(decision).resolves.toMatchObject({ approved: false, action: 'deny' });
  });

  /**
   * ADR-155 (аддендум B2): «Остановить таймер» переживает рестарт инстанса.
   *
   * Пауза жила только в памяти процесса: после рестарта перевзвод считал
   * **остаток** срока от `askedAt` и снимал остановленный человеком вопрос
   * отказом по таймауту. Теперь пауза — поля записи (`held` + `timeoutMs: 0`),
   * и `rearmPending` по ней таймер не взводит.
   */
  it('held: пауза durable — перевзвод после рестарта не взводит таймер', async () => {
    const repository = new MemoryPendingApprovalRepository();
    // Ожидание «до рестарта»: срок вот-вот истечёт (50 мс от 1000 мс назад) —
    // если бы перевзвод поставил таймер, оно снялось бы мгновенно.
    await repository.save(toPendingApprovalRecord({
      ...pending,
      timeoutMs: 50,
      askedAt: new Date(Date.now() - 1000).toISOString(),
    }, 's1'));
    const before = new PermissionApprovalManager(new EventBus(), { repository });
    await before.restoreFromRepository();
    expect((await before.holdRestored('approval_call_1', { sessionId: 's1' }))?.held).toBe(true);

    // «Рестарт»: новый менеджер поверх того же хранилища — пауза на месте.
    const bus = new EventBus();
    const after = new PermissionApprovalManager(bus, { repository });
    expect(await after.restoreFromRepository()).toBe(1);
    // DTO восстановленного ожидания отдаёт `held` из записи, а не константу.
    const restored = after.listPending('s1')[0]!;
    expect(restored.restored).toBe(true);
    expect(restored.held).toBe(true);

    const decision = after.rearmPending(after.getRestored('approval_call_1')!);
    // Пауза больше любого остатка: даже спустя «истёкшее» время ожидание живо.
    await new Promise((r) => setTimeout(r, 120));
    expect(after.listPending('s1')).toHaveLength(1);

    // Решение принимает человек — и только тогда ожидание закрывается.
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_call_1',
      session_id: 's1',
      action: 'allow',
    });
    await expect(decision).resolves.toMatchObject({ approved: true });
  });

  /**
   * ADR-155 (аддендум B2): пауза у **legacy**-записи (до появления флага).
   *
   * До `held` единственным следом «Остановить таймер» был `timeoutMs: 0` —
   * поэтому такая запись обязана читаться как пауза, иначе UI показал бы отсчёт
   * у остановленного вопроса, а `rearmPending` посчитал бы остаток срока.
   */
  it('legacy-запись без флага: пауза распознаётся по timeoutMs: 0', async () => {
    const repository = new MemoryPendingApprovalRepository();
    await repository.save({
      approvalId: 'approval_legacy_hold',
      sessionId: 's1',
      toolName: 'execute_shell',
      arguments: { command: 'ls' },
      reason: '',
      askedAt: new Date(Date.now() - 60_000).toISOString(),
      // До флага пауза писалась только так.
      timeoutMs: 0,
    });
    const bus = new EventBus();
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();

    const restored = manager.listPending('s1')[0]!;
    expect(restored.held).toBe(true);
    // Таймер не взводится и срок не считается (иначе вопрос снялся бы сразу).
    const decision = manager.rearmPending(manager.getRestored('approval_legacy_hold')!);
    await new Promise((r) => setTimeout(r, 20));
    expect(manager.listPending('s1')).toHaveLength(1);
    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_legacy_hold',
      session_id: 's1',
      action: 'allow',
    });
    await expect(decision).resolves.toMatchObject({ approved: true });
  });

  /**
   * ADR-155 (аддендум B2): «Разрешить в сессии» (`once: false`) — durable.
   *
   * Грант правила выдаёт резолвер начала хода уже после исполнения, поэтому
   * намерение человека обязано переживать рестарт вместе с решением.
   */
  it('recordPendingDecision: «Разрешить в сессии» (once:false) фиксируется durable', async () => {
    const repository = new MemoryPendingApprovalRepository();
    await repository.save(toPendingApprovalRecord({ ...pending }, 's1'));
    await repository.save(toPendingApprovalRecord({
      ...pending,
      request: { ...pending.request, approvalId: 'approval_call_once', callId: 'call_once' },
    }, 's1'));
    const manager = new PermissionApprovalManager(new EventBus(), { repository });
    await manager.restoreFromRepository();

    const saved = await manager.recordPendingDecision('approval_call_1', 'allow', {
      sessionId: 's1',
      decidedBy: 'user-1',
      once: false,
    });
    expect(saved?.record.once).toBe(false);
    await vi.waitFor(async () => {
      const records = await repository.list('s1');
      expect(records.find((r) => r.approvalId === 'approval_call_1')?.once).toBe(false);
    }, { timeout: 2000 });

    // Ответ без выбора «в сессии» (`once` не задан) поля не пишет — правило не
    // выдаётся (прежнее поведение «разрешить один раз»).
    const onceOnly = await manager.recordPendingDecision('approval_call_once', 'allow', {
      sessionId: 's1',
    });
    expect(onceOnly?.record.once).toBeUndefined();
  });

  it('rearmPending legacy-записи не закрепляет синтетическую связку и askedAt', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    // Legacy: запись опубликована до B2 — `callId` нет, `askedAt` в прошлом.
    const askedAt = new Date(Date.now() - 1000).toISOString();
    await repository.save({
      approvalId: 'approval_legacy',
      sessionId: 's1',
      toolName: 'execute_shell',
      arguments: { command: 'ls' },
      reason: '',
      askedAt,
      timeoutMs: 0,
    });
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();

    const record = manager.getRestored('approval_legacy')!;
    const decision = manager.rearmPending(record);
    await new Promise((r) => setTimeout(r, 10));

    // Пока перевзведённое ожидание ждёт ответа, durable-запись не переписана
    // прошлым: синтетический `callId` (`= approvalId`) не закреплён, исходная
    // метка «когда спросили» сохранена.
    const [stored] = await repository.list('s1');
    expect(stored?.approvalId).toBe('approval_legacy');
    expect(stored?.callId).toBeUndefined();
    expect(stored?.askedAt).toBe(askedAt);

    bus.publish('s1', 'permission.replied', {
      approval_id: 'approval_legacy',
      session_id: 's1',
      action: 'deny',
    });
    await expect(decision).resolves.toMatchObject({ approved: false, action: 'deny' });
  });
});
/**
 * Миграция 056: `callSessionId` — сессия, **в чьей истории** лежит вызов.
 *
 * `callId` говорит, какой вызов ждёт подтверждения, но не где он записан: у
 * ask'а саб-агента ожидание адресовано сессии родителя (`sessionId`), а
 * `assistant(tool_calls)` лежит в истории ребёнка. Поле пишется durable, иначе
 * ответ на восстановленное подтверждение искал бы открытый вызов обходом дерева
 * сессий (дорого, хрупко, ложно на недоступной ветке).
 */
describe('PermissionApprovalManager — callSessionId (миграция 056)', () => {
  const pending: Parameters<typeof toPendingApprovalRecord>[0] = {
    sessionId: 'parent',
    request: {
      approvalId: 'approval_call_1',
      callId: 'call_1',
      callSessionId: 'child',
      toolName: 'execute_shell',
      arguments: { command: 'ls -la' },
      reason: 'shell.* → ask',
    },
    timeoutMs: 5000,
    askedAt: '2026-01-01T00:00:00.000Z',
    held: false,
  };

  it('пишется в durable-запись и читается обратно', () => {
    const record = toPendingApprovalRecord(pending, 'parent');
    expect(record.callSessionId).toBe('child');
    // Область ожидания (кому адресован ask) и владелец истории — разные поля.
    expect(record.sessionId).toBe('parent');
    expect(toRestoredPendingApproval(record).request.callSessionId).toBe('child');
  });

  it('legacy-запись без callSessionId читается без поля (прежний путь)', () => {
    const legacy = toPendingApprovalRecord(pending, 'parent');
    delete (legacy as { callSessionId?: string }).callSessionId;
    expect(toRestoredPendingApproval(legacy).request.callSessionId).toBeUndefined();
  });

  it('публикация ожидания пишет владельца истории, и он переживает «рестарт»', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    // Подписчик «UI» — иначе ожидание закрылось бы как `noSubscribers`.
    bus.subscribe('parent', () => {});
    const manager = new PermissionApprovalManager(bus, { repository });
    const waiter = manager.prepareWaiter('parent', pending.request, 0);
    manager.publishWaiters([waiter]);

    // Durable-копия (отдельный стор): поле в ней, а не только в памяти процесса.
    const [stored] = await repository.list('parent');
    expect(stored?.callSessionId).toBe('child');

    // «Рестарт»: новый менеджер поверх того же стора видит того же владельца.
    const restarted = new PermissionApprovalManager(new EventBus(), { repository });
    await restarted.restoreFromRepository();
    expect(restarted.getRestored('approval_call_1')?.callSessionId).toBe('child');

    waiter.resolve({ approved: false, action: 'deny' });
  });

  it('перевзвод не теряет callSessionId и не выдумывает его legacy-записи', async () => {
    const bus = new EventBus();
    const repository = new MemoryPendingApprovalRepository();
    await repository.save({
      approvalId: 'approval_call_child',
      sessionId: 'parent',
      callId: 'call_child',
      callSessionId: 'child',
      toolName: 'execute_shell',
      arguments: {},
      reason: '',
      askedAt: new Date().toISOString(),
      timeoutMs: 0,
    });
    // Legacy: записи до миграции 056 поля не имеют — синтетического значения быть не должно.
    await repository.save({
      approvalId: 'approval_call_parent',
      sessionId: 'parent',
      callId: 'call_parent',
      toolName: 'execute_shell',
      arguments: {},
      reason: '',
      askedAt: new Date().toISOString(),
      timeoutMs: 0,
    });
    const manager = new PermissionApprovalManager(bus, { repository });
    await manager.restoreFromRepository();

    const byCall = await manager.listByCallId('parent');
    // Перевзвод — тот же шов, что у восстановления: запись переписывается, но
    // владелец истории остаётся прежним (его знает только durable-запись).
    const childWaiter = manager.rearmPending(byCall.get('call_child')!);
    const legacyWaiter = manager.rearmPending(byCall.get('call_parent')!);

    const records = await repository.list('parent');
    expect(records.find((r) => r.approvalId === 'approval_call_child')?.callSessionId)
      .toBe('child');
    expect(records.find((r) => r.approvalId === 'approval_call_parent')?.callSessionId)
      .toBeUndefined();

    // Отвечаем «allow»: отказ по одному ожиданию гасит каскадом соседнее
    // (PROP-127), а здесь важно, что перевзведённые ожидания живы и разрешаются.
    bus.publish('parent', 'permission.replied', {
      approval_id: 'approval_call_child',
      session_id: 'parent',
      action: 'allow',
    });
    bus.publish('parent', 'permission.replied', {
      approval_id: 'approval_call_parent',
      session_id: 'parent',
      action: 'allow',
    });
    await Promise.all([childWaiter, legacyWaiter]);
  });

  it('isApprovalForCallSession: своя сессия — да, чужая — нет, legacy — да', () => {
    expect(isApprovalForCallSession({ callSessionId: 'child' }, 'child')).toBe(true);
    expect(isApprovalForCallSession({ callSessionId: 'child' }, 'other')).toBe(false);
    // Legacy (поля нет) — принимаем: иначе записи до миграции перестали бы доигрываться.
    expect(isApprovalForCallSession({}, 'other')).toBe(true);
    expect(isApprovalForCallSession({ callSessionId: '  ' }, 'other')).toBe(true);
  });
});
