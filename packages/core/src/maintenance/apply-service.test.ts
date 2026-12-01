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
  applyStartEvent,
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

/**
 * Шапка лога установки (её формирует сервер) — две первые строки `lines`:
 * сообщение операции и фактический argv дочернего npm. Литералы, а не хелперы:
 * регресс «лог пуст» ловится именно сверкой готового текста.
 */
const HEADER = [
  'Установка @itphx/synth@1.2.3 (канал stable, реестр https://registry.npmjs.org)...',
  '$ npm install -g @itphx/synth@1.2.3 --prefer-online (npm 10.9.0)',
];

/**
 * Шапка без суффикса версии npm — то, что видит подписчик в окне до ответа
 * `npm --version`: сообщение операции + argv без ` (npm N)`.
 */
const HEADER_BASE = [HEADER[0]!, '$ npm install -g @itphx/synth@1.2.3 --prefer-online'];

/** Управляемый `npm --version`: тест сам решает, когда диагностика ответит. */
function deferredNpmVersion(): {
  npmVersion: () => Promise<string | undefined>;
  resolve: (version: string | undefined) => void;
} {
  let settle: ((version: string | undefined) => void) | undefined;
  return {
    npmVersion: () =>
      new Promise<string | undefined>((resolve) => {
        settle = resolve;
      }),
    resolve: (version) => settle?.(version),
  };
}

/**
 * Накопление строк вывода в обход spawn: реальный дочерний npm стартует уже
 * после детекта версии, поэтому ветку «вывод пришёл до суффикса» иначе не
 * проверить. Приватный метод — белый ящик, только для этого регресса.
 */
function pushRawLines(service: UpdateApplyService, raw: string): void {
  (
    service as unknown as { pushLines(input: string, kind: 'progress' | 'stderr'): void }
  ).pushLines(raw, 'progress');
}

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
      ...HEADER,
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

  /**
   * Баг владельца: «в логе обновления вообще ничего не отображается». Шапку
   * реконструировал клиент из кадра `start`, а первый же (пустой на старте)
   * `snapshot` стирал лог целиком. Теперь шапка — часть серверного `lines`.
   */
  describe('шапка лога формируется сервером (lines)', () => {
    it('start() кладёт шапку: сообщение операции + $ command (npm X)', async () => {
      const { npmInstall } = deferredInstall();
      const service = new UpdateApplyService({ npmInstall, npmVersion: async () => '10.9.0' });

      await service.start(INPUT);

      const snapshot = service.getSnapshot();
      expect(snapshot.state).toBe('running');
      expect(snapshot.lines).toEqual(HEADER);
      // Поля кадра `start` сохранены (обратная совместимость).
      expect(snapshot.message).toBe(HEADER[0]);
      expect(snapshot.command).toBe(INPUT.command);
      expect(snapshot.npmVersion).toBe('10.9.0');
    });

    it('шапка есть в снапшоте и после завершения установки', async () => {
      const service = new UpdateApplyService({
        npmInstall: async () => 0,
        npmVersion: async () => '10.9.0',
      });

      await service.start(INPUT);
      await vi.waitFor(() => expect(service.getSnapshot().state).toBe('done'));

      expect(service.getSnapshot().lines).toEqual(HEADER);
    });

    it('без версии npm шапка без суффикса (npm …)', async () => {
      const service = new UpdateApplyService({
        npmInstall: async () => 0,
        npmVersion: async () => undefined,
      });

      await service.start(INPUT);

      const snapshot = service.getSnapshot();
      expect(snapshot.npmVersion).toBeUndefined();
      expect(snapshot.lines).toEqual(HEADER_BASE);
    });

    it('отмена во время диагностики npm: шапка уже есть, суффикс версии не вписывается', async () => {
      let release: (() => void) | undefined;
      const service = new UpdateApplyService({
        npmInstall: async () => 0,
        npmVersion: () =>
          new Promise<string>((resolve) => {
            release = () => resolve('10.9.0');
          }),
      });

      // `start()` уже в `running`, шапка уже в логе — версии npm ещё нет.
      const started = service.start(INPUT);
      service.cancel();
      release?.();
      await started;

      const snapshot = service.getSnapshot();
      expect(snapshot.state).toBe('cancelled');
      // Лог относится к отменённой операции: шапка без суффикса, версия не
      // вписана (guard `runId` гасит дописывание после отмены).
      expect(snapshot.lines).toEqual(HEADER_BASE);
      expect(snapshot.npmVersion).toBeUndefined();
    });

    it('сброс (reset) очищает и шапку: лог относится к операции', async () => {
      const service = new UpdateApplyService({
        npmInstall: async () => 0,
        npmVersion: async () => '10.9.0',
      });

      await service.start(INPUT);
      await vi.waitFor(() => expect(service.getSnapshot().state).toBe('done'));
      service.reset();

      expect(service.getSnapshot()).toEqual({ state: 'idle', lines: [] });
    });

    /**
     * O2 (найдено верификацией): `start()` ставил `running` и `lines: []`
     * синхронно, а шапку писал только после `await detectNpmVersion()` (~100 мс).
     * Подписчик, пришедший в это окно (вторая вкладка, `resume()`), получал
     * `snapshot{lines: []}` — тот же симптом «пустой лог». Теперь шапка синхронна.
     */
    it('подписка сразу после start() видит шапку (версия npm ещё не ответила)', async () => {
      const { npmVersion, resolve } = deferredNpmVersion();
      const { npmInstall } = deferredInstall();
      const service = new UpdateApplyService({ npmInstall, npmVersion });

      const events: UpdateApplyEvent[] = [];
      service.subscribe((event) => events.push(event));

      const started = service.start(INPUT);
      // Диагностика не ответила: снапшот уже `running` и уже с шапкой.
      const snapshot = service.getSnapshot();
      expect(snapshot.state).toBe('running');
      expect(snapshot.lines).toEqual(HEADER_BASE);
      expect(snapshot.npmVersion).toBeUndefined();
      // Догон (вторая вкладка) получает тот же кадр `start` с полями операции.
      expect(applyStartEvent(snapshot)).toMatchObject({
        type: 'start',
        message: HEADER[0],
        version: '1.2.3',
        command: INPUT.command,
      });
      // Кадров до детекта нет: лог отдаётся снапшотом, а не потоком событий.
      expect(events).toEqual([]);

      resolve('10.9.0');
      await started;

      const after = service.getSnapshot();
      // Суффикс дописан во вторую строку: длина и порядок не меняются.
      expect(after.lines).toEqual(HEADER);
      expect(after.npmVersion).toBe('10.9.0');
      expect(events.map((event) => event.type)).toEqual(['start']);
    });

    it('вывод npm до ответа версии не теряется: правится только строка шапки', async () => {
      const { npmVersion, resolve } = deferredNpmVersion();
      const { npmInstall } = deferredInstall();
      const service = new UpdateApplyService({ npmInstall, npmVersion });

      const started = service.start(INPUT);
      // npm успел что-то вывести, пока шла диагностика.
      pushRawLines(service, 'added 1 package');
      expect(service.getSnapshot().lines).toEqual([...HEADER_BASE, 'added 1 package']);

      resolve('10.9.0');
      await started;

      const lines = service.getSnapshot().lines;
      expect(lines).toEqual([...HEADER, 'added 1 package']);
      // Длина не выросла, дубля шапки нет, вывод npm на месте и в том же порядке.
      expect(lines).toHaveLength(3);
      expect(lines.filter((line) => line.startsWith('Установка '))).toHaveLength(1);
      expect(lines.filter((line) => line.startsWith('$ '))).toHaveLength(1);
    });

    it('шапку вытеснил лимит — суффикс не дописывается и лог не восстанавливается', async () => {
      const { npmVersion, resolve } = deferredNpmVersion();
      const { npmInstall } = deferredInstall();
      const service = new UpdateApplyService({ npmInstall, npmVersion });

      const started = service.start(INPUT);
      pushRawLines(
        service,
        Array.from({ length: 260 }, (_, index) => `line ${index + 1}`).join('\n'),
      );
      const before = service.getSnapshot().lines;
      expect(before).toHaveLength(200);
      expect(before[0]).toBe('line 61');

      resolve('10.9.0');
      await started;

      const lines = service.getSnapshot().lines;
      expect(lines).toEqual(before);
      expect(lines.some((line) => line.includes('(npm 10.9.0)'))).toBe(false);
      // Версия npm остаётся доступна в поле снапшота — шапка тут ни при чём.
      expect(service.getSnapshot().npmVersion).toBe('10.9.0');
    });

    it('инъекция без npmVersion: суффикс не добавляется ни в окне, ни после детекта', async () => {
      const { npmVersion, resolve } = deferredNpmVersion();
      const { npmInstall } = deferredInstall();
      const service = new UpdateApplyService({ npmInstall, npmVersion });

      const started = service.start(INPUT);
      expect(service.getSnapshot().lines).toEqual(HEADER_BASE);

      resolve(undefined);
      await started;

      const snapshot = service.getSnapshot();
      expect(snapshot.npmVersion).toBeUndefined();
      expect(snapshot.lines).toEqual(HEADER_BASE);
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
