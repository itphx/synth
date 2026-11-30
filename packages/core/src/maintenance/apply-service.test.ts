// ADR-133: установка обновления — **фоновая** операция.
//
// Проверяем главное свойство: обрыв подписки (уход из раздела настроек →
// закрытый SSE) установку не прерывает — дочерний npm продолжает работать,
// `done`/аудит/рестарт выполняются без единого подписчика. Плюс: повторный
// запуск не плодит второй npm, отмена — только явная (`SIGTERM`).
import { describe, expect, it, vi } from 'vitest';
import { MemoryMaintenanceAuditRepository } from '../storage/memory/index.js';
import {
  UpdateApplyService,
  type NpmChildProcess,
  type NpmInstallContext,
  type UpdateApplyEvent,
  type UpdateApplyInput,
} from './apply-service.js';

const INPUT: UpdateApplyInput = {
  version: '1.2.3',
  channel: 'stable',
  registry: 'https://registry.npmjs.org',
  args: ['install', '-g', '@itphx/synth@1.2.3', '--prefer-online'],
  command: 'npm install -g @itphx/synth@1.2.3 --prefer-online',
  restart: false,
};

/** Управляемый «дочерний npm»: тест сам решает, когда процесс закроется. */
function fakeChild(): {
  child: NpmChildProcess;
  kill: ReturnType<typeof vi.fn>;
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  close: (code: number | null) => void;
} {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let onStdout: ((chunk: Buffer | string) => void) | null = null;
  let onStderr: ((chunk: Buffer | string) => void) | null = null;
  const kill = vi.fn(() => true);
  const child = {
    stdout: {
      on: (_event: 'data', cb: (chunk: Buffer | string) => void) => {
        onStdout = cb;
        return child.stdout;
      },
    },
    stderr: {
      on: (_event: 'data', cb: (chunk: Buffer | string) => void) => {
        onStderr = cb;
        return child.stderr;
      },
    },
    on: (event: string, cb: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return child;
    },
    kill,
  };
  return {
    child: child as unknown as NpmChildProcess,
    kill,
    stdout: (chunk) => onStdout?.(chunk),
    stderr: (chunk) => onStderr?.(chunk),
    close: (code) => {
      for (const cb of listeners.get('close') ?? []) cb(code);
    },
  };
}

/** Отложенная установка: тест сам завершает её (в т.ч. после отписки). */
function deferredInstall(): {
  npmInstall: (
    version: string,
    registry: string,
    context: NpmInstallContext,
  ) => Promise<number>;
  finish: (code: number) => void;
} {
  let settle: ((code: number) => void) | undefined;
  const npmInstall = vi.fn(
    (_version: string, _registry: string, _context: NpmInstallContext): Promise<number> =>
      new Promise<number>((resolve) => {
        settle = resolve;
      }),
  );
  return { npmInstall, finish: (code) => settle?.(code) };
}

describe('UpdateApplyService (ADR-133): установка вне SSE-подписчика', () => {
  it('продолжается после отписки всех подписчиков: done + аудит + рестарт', async () => {
    const audit = new MemoryMaintenanceAuditRepository();
    const { npmInstall, finish } = deferredInstall();
    const requestRestart = vi.fn(async () => ({ accepted: true }));
    const service = new UpdateApplyService({
      npmInstall,
      audit,
      requestRestart,
      npmVersion: async () => '10.9.0',
    });

    const events: UpdateApplyEvent[] = [];
    const unsubscribe = service.subscribe((event) => events.push(event));
    const outcome = await service.start({ ...INPUT, restart: true });

    expect(outcome.started).toBe(true);
    expect(service.getSnapshot()).toMatchObject({
      state: 'running',
      version: '1.2.3',
      channel: 'stable',
      command: INPUT.command,
      npmVersion: '10.9.0',
      restartScheduled: true,
    });
    await vi.waitFor(() => expect(npmInstall).toHaveBeenCalledTimes(1));

    // Клиент ушёл из раздела: подписка (SSE) закрыта, подписчиков больше нет.
    unsubscribe();

    finish(0);
    await vi.waitFor(() => expect(service.getSnapshot().state).toBe('done'));

    const snapshot = service.getSnapshot();
    expect(snapshot.restartScheduled).toBe(true);
    expect(snapshot.message).toContain('перезапускается');
    expect(snapshot.finishedAt).toBeDefined();
    // Ни одного живого подписчика не было — а результат и побочные эффекты есть.
    expect(events.map((event) => event.type)).toEqual(['start']);
    const list = await audit.list();
    expect(list.map((entry) => entry.op)).toEqual(['update.applied']);
    expect(list[0]!.details).toMatchObject({ to: '1.2.3', channel: 'stable' });
    await vi.waitFor(() => expect(requestRestart).toHaveBeenCalledTimes(1));
  });

  it('повторный start во время running не запускает второй npm', async () => {
    const { npmInstall, finish } = deferredInstall();
    const service = new UpdateApplyService({ npmInstall, npmVersion: async () => undefined });

    expect((await service.start(INPUT)).started).toBe(true);
    await vi.waitFor(() => expect(npmInstall).toHaveBeenCalledTimes(1));

    const second = await service.start({ ...INPUT, version: '2.0.0' });
    expect(second.started).toBe(false);
    expect(npmInstall).toHaveBeenCalledTimes(1);
    // Целевая версия осталась версией идущей операции.
    expect(service.getSnapshot().version).toBe('1.2.3');

    finish(0);
    await vi.waitFor(() => expect(service.getSnapshot().state).toBe('done'));
    // После завершения новый запуск снова разрешён.
    expect((await service.start({ ...INPUT, version: '2.0.0' })).started).toBe(true);
  });

  it('cancel(): SIGTERM дочернему npm, состояние cancelled, close его не переписывает', async () => {
    const { child, kill, close } = fakeChild();
    const spawnMock = vi.fn(() => child);
    const service = new UpdateApplyService({
      spawn: spawnMock,
      npmVersion: async () => '10.9.0',
    });

    const events: UpdateApplyEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.start(INPUT);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    expect(service.getSnapshot().state).toBe('running');

    const cancelled = service.cancel();
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.message).toBe('Установка отменена');
    expect(events.at(-1)).toEqual({ type: 'error', message: 'Установка отменена' });

    // Процесс закрылся уже после отмены — состояние остаётся `cancelled`.
    close(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(service.getSnapshot().state).toBe('cancelled');
    // Повторная отмена идемпотентна (второй SIGTERM не нужен).
    expect(service.cancel().state).toBe('cancelled');
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('вывод npm копится в lines и уходит подписчикам построчно', async () => {
    const { child, stdout, stderr, close } = fakeChild();
    const service = new UpdateApplyService({
      spawn: () => child,
      npmVersion: async () => '10.9.0',
    });
    const events: UpdateApplyEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.start(INPUT);
    stdout('added 1 package\n\nadded 2 packages\n');
    stderr('npm warn deprecated\n');

    expect(service.getSnapshot().lines).toEqual([
      'added 1 package',
      'added 2 packages',
      'npm warn deprecated',
    ]);
    expect(events.filter((event) => event.type === 'progress')).toEqual([
      { type: 'progress', data: 'added 1 package' },
      { type: 'progress', data: 'added 2 packages' },
    ]);
    expect(events.filter((event) => event.type === 'stderr')).toEqual([
      { type: 'stderr', data: 'npm warn deprecated' },
    ]);

    close(0);
    await vi.waitFor(() => expect(service.getSnapshot().state).toBe('done'));
  });

  it('провал npm: состояние error, понятная причина (TLS) и аудит update.failed', async () => {
    const audit = new MemoryMaintenanceAuditRepository();
    const service = new UpdateApplyService({
      npmInstall: async () => ({
        code: 1,
        stderr: 'attempt 1 failed with SELF_SIGNED_CERT_IN_CHAIN',
      }),
      audit,
      npmVersion: async () => undefined,
    });

    await service.start(INPUT);
    await vi.waitFor(() => expect(service.getSnapshot().state).toBe('error'));

    const snapshot = service.getSnapshot();
    expect(snapshot.error).toContain('SELF_SIGNED_CERT_IN_CHAIN');
    expect(snapshot.error).toContain('security.tls / NODE_EXTRA_CA_CERTS');
    await vi.waitFor(async () => {
      const list = await audit.list();
      expect(list.map((entry) => entry.op)).toEqual(['update.failed']);
    });
  });

  it('reset() возвращает idle (новый запуск после завершённой операции)', async () => {
    const service = new UpdateApplyService({
      npmInstall: async () => 0,
      npmVersion: async () => undefined,
    });
    await service.start(INPUT);
    await vi.waitFor(() => expect(service.getSnapshot().state).toBe('done'));

    service.reset();
    expect(service.getSnapshot()).toEqual({ state: 'idle', lines: [] });
  });

  /**
   * Баг владельца: после установки кэш проверки продолжал предлагать ту же
   * (уже установленную) версию. Теперь успешное завершение npm точечно
   * отмечает установку в кэше (инъекция — реальный `dataDir` не трогаем).
   */
  it('успешная установка отмечается в кэше проверки (markApplied)', async () => {
    const markApplied = vi.fn(async () => true);
    const requestRestart = vi.fn(async () => ({ accepted: true }));
    const service = new UpdateApplyService({
      npmInstall: async () => 0,
      npmVersion: async () => undefined,
      markApplied,
      requestRestart,
    });

    await service.start({ ...INPUT, restart: true });
    await vi.waitFor(() => expect(service.getSnapshot().state).toBe('done'));

    expect(markApplied).toHaveBeenCalledWith({ channel: 'stable', version: '1.2.3' });
    // Отметка кэша идёт до запроса рестарта — процесс завершится по exit 75.
    await vi.waitFor(() => expect(requestRestart).toHaveBeenCalledTimes(1));
    expect(markApplied.mock.invocationCallOrder[0]!).toBeLessThan(
      requestRestart.mock.invocationCallOrder[0]!,
    );
  });

  it('провал npm не отмечает установку в кэше', async () => {
    const markApplied = vi.fn(async () => true);
    const service = new UpdateApplyService({
      npmInstall: async () => ({ code: 1, stderr: 'npm error code ETARGET' }),
      npmVersion: async () => undefined,
      markApplied,
    });

    await service.start(INPUT);
    await vi.waitFor(() => expect(service.getSnapshot().state).toBe('error'));

    expect(markApplied).not.toHaveBeenCalled();
  });

  it('сбой записи кэша не ломает установку (состояние всё равно done)', async () => {
    const markApplied = vi.fn(async () => {
      throw new Error('EACCES');
    });
    const service = new UpdateApplyService({
      npmInstall: async () => 0,
      npmVersion: async () => undefined,
      markApplied,
    });

    await service.start(INPUT);
    await vi.waitFor(() => expect(markApplied).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(service.getSnapshot().state).toBe('done'));
    expect(service.getSnapshot().error).toBeUndefined();
  });
});
