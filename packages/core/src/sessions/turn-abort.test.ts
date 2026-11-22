/**
 * «Стоп» хода — две фазы (`sessions/turn-abort.ts`).
 *
 * Перф длинных сессий: «начало» остановки (персистентный флаг отмены, отмена
 * активного стрима, `requestStop` процессора) — дешёвое и обязано произойти
 * **до** ответа клиенту; «после» (снятие флага/`queueStopped`/`queue.stalled`,
 * возврат steer-инъекций в очередь) — записи в документ сессии, и на истории в
 * тысячи сообщений они стоят секунды. Поэтому «после» можно отложить
 * (`options.defer`), не меняя итог по умолчанию (прежнее поведение: дождаться
 * всего, вернуть полный результат — так работает тул `synth_session_stop` и
 * роут с `?wait=1`).
 *
 * Проверяется:
 *   • без `defer` — прежняя семантика: итог полный (`queueStopped`/`pending`),
 *     флаг снят, `queue.stalled` опубликован;
 *   • с `defer` — результат с `deferred: true` приходит до «после»-фазы,
 *     `orchestrator.cancel`/`requestStop` уже вызваны, а отпущенная «после»-фаза
 *     доигрывает (флаг снят, инъекция вернулась в очередь);
 *   • сбой «после»-фазы при `defer` — в `onAfterError`, ответ не меняется;
 *   • живой процессор очереди — флаг не снимаем (следующий запуск не отменится).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message, Session } from '@itphx/synth-shared';
import { EventBus } from '../events/bus.js';
import { FileStore } from '../storage/file-store.js';
import { SessionManager } from './manager.js';
import { abortSessionTurn, type AbortSessionTurnDeps } from './turn-abort.js';

/** Шлюз: «висящая» запись начинается (`started`) и отпускается (`release`). */
function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  return { opened, started, release, markStarted };
}

describe('abortSessionTurn — «начало» и «после»', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let session: Session;
  let deps: AbortSessionTurnDeps;
  let requestStop: ReturnType<typeof vi.fn>;
  let cancel: ReturnType<typeof vi.fn<(streamId: string) => void>>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-turn-abort-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    requestStop = vi.fn().mockReturnValue(false);
    cancel = vi.fn<(streamId: string) => void>();
    deps = {
      sessionManager,
      orchestrator: { cancel },
      queueManager: { requestStop } as unknown as AbortSessionTurnDeps['queueManager'],
      eventBus,
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** «Висящий» `mutateMeta`: начиная с `hangFrom`-го вызова ждёт `opened`. */
  function hangMutateMeta(hangFrom: number, g: ReturnType<typeof gate>) {
    const real = SessionManager.prototype.mutateMeta.bind(sessionManager);
    let calls = 0;
    vi.spyOn(sessionManager, 'mutateMeta').mockImplementation(
      async (id, mutator, opts) => {
        calls += 1;
        if (calls >= hangFrom) {
          g.markStarted();
          await g.opened;
        }
        return real(id, mutator, opts);
      },
    );
  }

  it('без defer — прежняя семантика: итог полный, флаг снят, queue.stalled опубликован', async () => {
    const queued: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('в очереди')],
      content: 'в очереди',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    };
    await sessionManager.addPendingMessage(session.id, queued);
    const types: string[] = [];
    eventBus.subscribe(session.id, (event) => { types.push(event.type); });

    const result = await abortSessionTurn(deps, session.id);

    expect(result).toMatchObject({
      sessionId: session.id,
      processorStopped: false,
      queueStopped: true,
      pending: 1,
    });
    expect(result!.deferred).toBeUndefined();
    expect((await sessionManager.getSession(session.id))!.status.cancelRequested).toBeUndefined();
    expect(types).toContain('queue.stalled');
  });

  it('defer — результат до «после»-фазы; отпущенная фаза доигрывает', async () => {
    const g = gate();
    hangMutateMeta(2, g);
    const deferred: Array<() => Promise<void>> = [];

    const result = await abortSessionTurn(deps, session.id, session, {
      defer: (run) => { deferred.push(run); },
    });

    // «Начало» уже сделано, «после» — только запланировано.
    expect(result).toMatchObject({ deferred: true, processorStopped: false });
    expect(deferred).toHaveLength(1);
    expect((await sessionManager.getSession(session.id))!.status.cancelRequested).toBe(true);

    // Отпускаем «висящую» правку — «после»-фаза доходит до конца.
    const running = deferred[0]!();
    await g.started;
    g.release();
    await running;
    expect((await sessionManager.getSession(session.id))!.status.cancelRequested).toBeUndefined();
  });

  it('defer + сбой «после»-фазы → onAfterError, промис не падает', async () => {
    let calls = 0;
    const real = SessionManager.prototype.mutateMeta.bind(sessionManager);
    vi.spyOn(sessionManager, 'mutateMeta').mockImplementation(async (id, mutator, opts) => {
      calls += 1;
      if (calls >= 2) throw new Error('порт недоступен');
      return real(id, mutator, opts);
    });
    const onAfterError = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deferred: Array<() => Promise<void>> = [];

    const result = await abortSessionTurn(deps, session.id, session, {
      defer: (run) => { deferred.push(run); },
      onAfterError,
    });
    await expect(deferred[0]!()).resolves.toBeUndefined();

    expect(result).toMatchObject({ deferred: true });
    expect(onAfterError).toHaveBeenCalledTimes(1);
    // Ответ не меняется: сбой best-effort уходит в лог/обработчик, не наружу.
    expect(warn).not.toHaveBeenCalled();
  });

  it('orchestrator.cancel и requestStop вызваны до «после»-фазы, флаг не снимается при живом процессоре', async () => {
    requestStop.mockReturnValue(true);
    session.currentStream = {
      streamId: 'st1',
      message: '',
      startedAt: nowISO(),
      cancelled: false,
    };
    await sessionManager.updateSession(session);
    const deferred: Array<() => Promise<void>> = [];

    const result = await abortSessionTurn(deps, session.id, await sessionManager.getSession(session.id), {
      defer: (run) => { deferred.push(run); },
    });

    expect(cancel).toHaveBeenCalledWith('st1');
    expect(requestStop).toHaveBeenCalledWith(session.id);
    expect(result).toMatchObject({ wasRunning: true, processorStopped: true, deferred: true });

    await deferred[0]!();
    // Процессор жив — флаг остаётся его заботой (иначе следующий запуск отменится).
    expect((await sessionManager.getSession(session.id))!.status.cancelRequested).toBe(true);
  });
});
