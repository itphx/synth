import { describe, it, expect, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PermissionEvaluator } from './permission/evaluator.js';
import {
  applyDirectoryAllow,
  applyShellAllow,
  grantSessionToolAllow,
} from './orchestrator/grants.js';
import type { OrchestratorDepsSource } from './orchestrator/deps-wiring.js';
import { shellGrantPlan, shellSavePatterns } from './security/shell-guard.js';
import type { PermissionConfig, PermissionRuleMeta, Session } from '@itphx/synth-shared';
import type { ShellPolicy } from './security/shell-guard.js';

/**
 * Точечные тесты выдачи сессионного shell-гранта: форма правила
 * `execute_shell` (паттерны) и снятие динамического ask следующим check.
 */
/**
 * Снимок зависимостей фасада для модульных функций гранта (ADR-095 шаг O9c:
 * тела переехали из класса в `orchestrator/grants.ts`, `this._X` → `source.X`).
 * Тест подаёт ровно те поля, которые читает грант.
 */
/** Лёгкий снимок сессии → `Session` (тест подаёт только читаемые грантом поля). */
function asSession(session: GrantSession): Session {
  return session as unknown as Session;
}

function asSource(ctx: Record<string, unknown>): OrchestratorDepsSource {
  return {
    permissionConfig: ctx._permissionConfig,
    sessionManager: ctx._sessionManager,
    eventBus: ctx._eventBus,
    profilesStore: ctx._profilesStore,
    getObfuscationMap: ctx._getObfuscationMap,
    grantSessionAllowResolved: ctx._grantSessionAllowResolved,
  } as unknown as OrchestratorDepsSource;
}

const SHELL_POLICY: ShellPolicy = {
  deniedPaths: ['/etc/shadow'],
  deniedPrefixes: ['~/.ssh'],
  approvalPaths: ['~/.ssh/config'],
  deniedCommandPrefixes: ['rm -rf /'],
};

/** Лёгкий снимок сессии для фейковых менеджеров гранта. */
type GrantSession = {
  id: string;
  ownerId?: string;
  parentId?: string;
  updatedAt?: string;
  settings: { permission: PermissionConfig; permissionRuleMeta?: PermissionRuleMeta[] };
};

/** Фейковое хранилище: id → документ сессии. */
type GrantStore = Map<string, GrantSession>;

/**
 * Фейк `SessionManager.mutateMeta` с семантикой порта: мутатор работает со
 * **свежим** документом из стора, `touchUpdatedAt:false` не двигает `updatedAt`,
 * `shouldWrite:false` — записи нет. `calls` собирает вызовы (вместо прежнего
 * шпиона `saveSession`).
 */
function fakeMutateMeta(
  store: GrantStore,
  calls?: Array<{ sessionId: string; touchUpdatedAt?: boolean }>,
) {
  return async (
    sessionId: string,
    mutator: (meta: GrantSession) => unknown,
    opts?: { touchUpdatedAt?: boolean; shouldWrite?: (value: unknown) => boolean },
  ): Promise<
    | { found: false }
    | { found: true; value: unknown; session: GrantSession }
  > => {
    calls?.push({ sessionId, ...(opts?.touchUpdatedAt !== undefined ? { touchUpdatedAt: opts.touchUpdatedAt } : {}) });
    const current = store.get(sessionId);
    if (!current) return { found: false };
    const meta = structuredClone(current);
    const value = mutator(meta);
    if (opts?.shouldWrite && !opts.shouldWrite(value)) {
      return { found: true, value, session: structuredClone(current) };
    }
    if (opts?.touchUpdatedAt !== false) meta.updatedAt = new Date().toISOString();
    store.set(sessionId, structuredClone(meta));
    return { found: true, value, session: meta };
  };
}

/** Стор с одной сессией (клон: правки идут в стор, не в объект вызывающего). */
function grantStore(session: GrantSession): GrantStore {
  return new Map([[session.id, structuredClone(session)]]);
}

describe('shell-грант сессии (оркестратор)', () => {
  it('_applyShellAllow смёрживает паттерны, не заменяя строковый allow', () => {
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
    };
    const merged = applyShellAllow(asSource(ctx), undefined, ['git status *', 'ls *']);
    expect(merged.rules.execute_shell).toEqual({
      'git status *': 'allow',
      'ls *': 'allow',
    });

    const keep = applyShellAllow(asSource(ctx), {
      rules: { execute_shell: 'allow' },
      askTimeoutMs: 30_000,
    }, ['cat *']);
    expect(keep.rules.execute_shell).toBe('allow');
  });

  it('_applyShellAllow: строковый ask сохраняет catch-all, deny не перебивается', () => {
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
    };
    // Строковый `ask` → объект с catch-all: неодобренные команды спрашиваются.
    const merged = applyShellAllow(asSource(ctx), {
      rules: { execute_shell: 'ask' },
      askTimeoutMs: 30_000,
    }, ['ls *']);
    expect(merged.rules.execute_shell).toEqual({ '*': 'ask', 'ls *': 'allow' });

    // `deny` грантом не перебивается.
    const denied = applyShellAllow(asSource(ctx), {
      rules: { execute_shell: 'deny' },
      askTimeoutMs: 30_000,
    }, ['ls *']);
    expect(denied.rules.execute_shell).toBe('deny');
  });

  it('грант из строкового ask: одобренная команда — allow, неодобренная — ask', () => {
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
    };
    const merged = applyShellAllow(asSource(ctx), {
      rules: { execute_shell: 'ask' },
      askTimeoutMs: 30_000,
    }, ['ls *']);
    const decision = (command: string) => new PermissionEvaluator(merged).check({
      toolName: 'execute_shell',
      params: { command },
      workingDir: '/workspace/project',
      sessionMode: 'act',
      planMode: 'auto',
      planApproved: false,
      shellPolicy: SHELL_POLICY,
    }).action;
    expect(decision('ls -la')).toBe('allow');
    expect(decision('rm -rf x')).toBe('ask');
  });

  it('нерезолвимая динамика: грант не выдаётся, конфиг не меняется и не сохраняется', async () => {
    const session: GrantSession = {
      id: 's1',
      ownerId: 'user1',
      parentId: undefined,
      settings: { permission: { rules: { execute_shell: 'ask' }, askTimeoutMs: 30_000 } as PermissionConfig },
    };
    const store = grantStore(session);
    const mutateCalls: Array<{ sessionId: string; touchUpdatedAt?: boolean }> = [];
    const publish = vi.fn();
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
      _sessionManager: { mutateMeta: fakeMutateMeta(store, mutateCalls) },
      _eventBus: { publish },
    };

    const config = await grantSessionToolAllow(
      asSource(ctx),
      asSession(session),
      'execute_shell',
      { command: "C='cat /etc/shadow'; $C" },
      '/workspace/project',
    );

    // Не `execute_shell: 'allow'` (шире одобренного) и не объект с паттерном.
    expect(config.rules.execute_shell).toBe('ask');
    expect(config).toBe(session.settings.permission);
    // Зря не сохраняем и не паблишим.
    expect(mutateCalls).toHaveLength(0);
    expect(publish).not.toHaveBeenCalled();
    // Fallback на грант по путям не сработал: конфиг не тронут вовсе
    // (проверка идентичности выше — сильнее прежнего шпиона на методе).
    expect(config.rules.external_directory).toBeUndefined();
  });

  it('без trigger (восстановленная запись): грант не выдаётся — конфиг не меняется', async () => {
    // ADR-029 (аудит 0.13.8, MEDIUM): виновник неизвестен → командный паттерн
    // «на всю команду» шире одобренного (`rm -rf /srv/data` → вечный `rm *`).
    // Живая ветка всегда передаёт trigger (решение permission-слоя); у
    // восстановленного после рестарта ожидания trigger берётся из снимка, а у
    // старых записей его нет → гранта нет вовсе (fail-closed).
    const session: GrantSession = {
      id: 's1',
      ownerId: 'user1',
      parentId: undefined,
      settings: { permission: { rules: { execute_shell: 'ask' }, askTimeoutMs: 30_000 } as PermissionConfig },
    };
    const store = grantStore(session);
    const mutateCalls: Array<{ sessionId: string; touchUpdatedAt?: boolean }> = [];
    const publish = vi.fn();
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
      _sessionManager: { mutateMeta: fakeMutateMeta(store, mutateCalls) },
      _eventBus: { publish },
    };

    const config = await grantSessionToolAllow(
      asSource(ctx),
      asSession(session),
      'execute_shell',
      { command: 'rm -rf /srv/data' },
      '/workspace/project',
    );

    // Ни `execute_shell: 'allow'`, ни паттерна `rm *` — конфиг не тронут.
    expect(config).toBe(session.settings.permission);
    expect(config.rules.execute_shell).toBe('ask');
    expect(mutateCalls).toHaveLength(0);
    expect(publish).not.toHaveBeenCalled();
    // Fallback на грант по путям не сработал: конфиг не тронут вовсе
    // (проверка идентичности выше — сильнее прежнего шпиона на методе).
    expect(config.rules.external_directory).toBeUndefined();
  });

  it('сценарий: `cd "$HOME" && ls -la` — командный паттерн external-ask НЕ снимает', () => {
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
    };
    const command = 'cd "$HOME" && ls -la';
    const patterns = shellSavePatterns(command);
    expect(patterns).toEqual(['cd *', 'ls *']);
    const merged = applyShellAllow(asSource(ctx), {
      rules: { execute_shell: 'ask' },
      askTimeoutMs: 30_000,
    }, patterns ?? []);
    const decision = (cmd: string) => new PermissionEvaluator(merged).check({
      toolName: 'execute_shell',
      params: { command: cmd },
      workingDir: '/workspace/project',
      sessionMode: 'act',
      planMode: 'auto',
      planApproved: false,
      shellPolicy: SHELL_POLICY,
    });
    // `cd $HOME` — реальный доступ вне периметра: снимается только правилом
    // `external_directory` на каталог (грант каталогом), не паттерном команды.
    const d = decision(command);
    expect(d.action).toBe('ask');
    expect(d.askKind).toBe('external');
    expect(decision('rm -rf x').action).toBe('ask');
  });

  it('сценарий: грант паттернами для команд внутри периметра — повтор разрешён', () => {
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
    };
    const command = 'cd sub && ls -la';
    const patterns = shellSavePatterns(command);
    expect(patterns).toEqual(['cd *', 'ls *']);
    const merged = applyShellAllow(asSource(ctx), {
      rules: { execute_shell: 'ask' },
      askTimeoutMs: 30_000,
    }, patterns ?? []);
    const decision = (cmd: string) => new PermissionEvaluator(merged).check({
      toolName: 'execute_shell',
      params: { command: cmd },
      workingDir: '/workspace/project',
      sessionMode: 'act',
      planMode: 'auto',
      planApproved: false,
      shellPolicy: SHELL_POLICY,
    }).action;
    expect(decision(command)).toBe('allow');
    expect(decision('rm -rf x')).toBe('ask');
  });
});

/**
 * Грант по сегменту-виновнику: для непроверяемой динамики командный паттерн не
 * выдаётся, вместо него — каталог (`external_directory`). `protected` грантом
 * не снимается (жёсткий слой выше правил, ADR-029).
 */
describe('shell-грант сессии: каталог вместо паттерна', () => {
  const baseSession = (): GrantSession => ({
    id: 's1',
    ownerId: 'user1',
    parentId: undefined,
    settings: { permission: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig },
  });

  it('_applyDirectoryAllow: объект правила, строки allow/deny не понижаются', () => {
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
    };
    const merged = applyDirectoryAllow(asSource(ctx), undefined, ['/x']);
    // Каталог разрешается целиком: сам каталог и его непосредственное
    // содержимое (`*` не пересекает `/`, поэтому `<dir>/*` каталог не покрывает).
    expect(merged.rules.external_directory).toEqual({ '/x': 'allow', '/x/*': 'allow' });

    const keep = applyDirectoryAllow(asSource(ctx), {
      rules: { external_directory: 'allow' },
      askTimeoutMs: 30_000,
    }, ['/x']);
    expect(keep.rules.external_directory).toBe('allow');

    const mergedIntoObject = applyDirectoryAllow(asSource(ctx), {
      rules: { external_directory: { '/other/*': 'deny' } },
      askTimeoutMs: 30_000,
    }, ['/x']);
    // Существующие ключи сохраняются, добавляются ключи каталога.
    expect(mergedIntoObject.rules.external_directory).toEqual({
      '/other/*': 'deny',
      '/x': 'allow',
      '/x/*': 'allow',
    });
  });

  it('dynamic-ask: пишется external_directory на каталог, execute_shell не пишется', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synth-grant-'));
    try {
      await writeFile(join(root, 'a.js'), 'x');
      const session = baseSession();
      const published: string[] = [];
      const store = grantStore(session);
      let writes = 0;
      const ctx = {
        _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
        _sessionManager: {
          // Запись — только точечная мутация метаданных, без `touchUpdatedAt`.
          mutateMeta: async (
            id: string,
            mutator: (meta: GrantSession) => unknown,
            opts?: { touchUpdatedAt?: boolean },
          ) => {
            writes += 1;
            expect(id).toBe('s1');
            expect(opts?.touchUpdatedAt).toBe(false);
            return fakeMutateMeta(store)(id, mutator, opts);
          },
        },
        _eventBus: { publish: (_s: string, type: string) => { published.push(type); } },
            };

      const command = `cd ${root}; grep -l "н" *.js | head -20`;
      const config = await grantSessionToolAllow(
        asSource(ctx),
        asSession(session),
        'execute_shell',
        { command },
        '/workspace/project',
        { params: { path: '*.js' }, askKind: 'dynamic' },
      );

      // Командный паттерн не выдан, каталог — выдан.
      expect(config.rules.execute_shell).toBeUndefined();
      expect(config.rules.external_directory).toEqual({ [root]: 'allow', [`${root}/*`]: 'allow' });
      expect(writes).toBe(1);
      expect(published).toEqual(['session.updated']);

      // Следующий такой же ask снят каталогом (совпадения внутри разрешённого).
      const decision = new PermissionEvaluator(config).check({
        toolName: 'execute_shell',
        params: { command: `grep -l x ${root}/*.js` },
        workingDir: '/workspace/project',
        sessionMode: 'act',
        planMode: 'auto',
        planApproved: false,
        shellPolicy: SHELL_POLICY,
      });
      expect(decision.action).toBe('allow');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('external-ask: грант — каталог из askPaths, execute_shell не пишется', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synth-grant-ext-'));
    const outside = await mkdtemp(join(tmpdir(), 'synth-grant-ext-out-'));
    try {
      const outsideFile = join(outside, 'a.txt');
      await writeFile(outsideFile, 'x');
      const session = baseSession();
      const store = grantStore(session);
      const ctx = {
        _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
        _sessionManager: { mutateMeta: fakeMutateMeta(store) },
        _eventBus: { publish: () => {} },
            };

      const command = `cat ${outsideFile}`;
      const config = await grantSessionToolAllow(
        asSource(ctx),
        asSession(session),
        'execute_shell',
        { command },
        root,
        { params: { path: outsideFile }, askKind: 'external', paths: [outsideFile] },
      );

      // Командный паттерн не выдан: грант — каталогом внешнего файла.
      expect(config.rules.execute_shell).toBeUndefined();
      expect(config.rules.external_directory).toEqual({
        [outside]: 'allow',
        [`${outside}/*`]: 'allow',
      });

      // Повтор той же команды снят правилом external_directory.
      const decision = new PermissionEvaluator(config).check({
        toolName: 'execute_shell',
        params: { command },
        workingDir: root,
        sessionMode: 'act',
        planMode: 'auto',
        planApproved: false,
        shellPolicy: SHELL_POLICY,
      });
      expect(decision.action).toBe('allow');
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('каталог гранта считается от рабочего каталога + cwd тула', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synth-grant-cwd-'));
    try {
      const session = baseSession();
      const store = grantStore(session);
      const ctx = {
        _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
        _sessionManager: { mutateMeta: fakeMutateMeta(store) },
        _eventBus: { publish: () => {} },
            };

      // `cwd: 'sub'` тула — относительно рабочего каталога, не каталога процесса.
      const config = await grantSessionToolAllow(
        asSource(ctx),
        asSession(session),
        'execute_shell',
        { command: 'grep -l "н" *.js', cwd: 'sub' },
        root,
        { params: { path: '*.js' }, askKind: 'dynamic' },
      );
      const sub = join(root, 'sub');
      expect(config.rules.external_directory).toEqual({ [sub]: 'allow', [`${sub}/*`]: 'allow' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('protected-ask: грант не выдаётся (конфиг не меняется)', async () => {
    const session = baseSession();
    const store = grantStore(session);
    const mutateCalls: Array<{ sessionId: string; touchUpdatedAt?: boolean }> = [];
    const publish = vi.fn();
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
      _sessionManager: { mutateMeta: fakeMutateMeta(store, mutateCalls) },
      _eventBus: { publish },
    };

    const config = await grantSessionToolAllow(
      asSource(ctx),
      asSession(session),
      'execute_shell',
      { command: 'cat ~/.ssh/config' },
      '/workspace/project',
      { params: { path: '~/.ssh/config' }, askKind: 'protected' },
    );

    expect(config).toBe(session.settings.permission);
    expect(mutateCalls).toHaveLength(0);
    expect(publish).not.toHaveBeenCalled();
  });

  it('сессия не найдена → ошибка (паритет с `withLock`), а не молчаливый пропуск', async () => {
    const session: GrantSession = {
      id: 's-missing',
      settings: { permission: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig },
    };
    const publish = vi.fn();
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
      // Пустой стор: мутация вернёт `found:false`.
      _sessionManager: { mutateMeta: fakeMutateMeta(new Map()) },
      _eventBus: { publish },
    };

    await expect(grantSessionToolAllow(
      asSource(ctx),
      asSession(session),
      'read_file',
      { file_path: 'a.txt' },
      '/workspace/project',
    )).rejects.toThrow('Session s-missing not found');
    expect(publish).not.toHaveBeenCalled();
  });

  it('родитель не найден → ошибка (паритет с `withLock`)', async () => {
    const child: GrantSession = {
      id: 's-child',
      parentId: 's-absent',
      settings: { permission: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig },
    };
    const store = grantStore(child);
    const publish = vi.fn();
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
      _sessionManager: { mutateMeta: fakeMutateMeta(store) },
      _eventBus: { publish },
    };

    await expect(grantSessionToolAllow(
      asSource(ctx),
      asSession(child),
      'read_file',
      { file_path: 'a.txt' },
      '/workspace/project',
    )).rejects.toThrow('Session s-absent not found');
    // Грант ребёнка при этом записан (мутация прошла до ошибки по родителю).
    expect(store.get('s-child')!.settings.permission.rules.read_file).toEqual({
      '/workspace/project/a.txt': 'allow',
    });
  });
});

/**
 * Гонка «несколько одобрений подряд»: вызывающий держит **снимок** сессии
 * (у живого хода это объект хода, у HTTP-ответа — загруженный ранее документ),
 * а `mutateMeta` отдаёт свежий документ из хранилища. Грант обязан считаться от
 * свежей базы внутри мутатора, иначе второй грант затирает первый (в панели
 * «Сессионные одобрения» виден только последний пункт).
 */
describe('грант сессии: последовательные одобрения не затирают друг друга', () => {
  const baseSession = (): GrantSession => ({
    id: 's1',
    ownerId: 'user1',
    settings: { permission: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig },
  });

  /** Фейк менеджера сессий с настоящей семантикой: мутатор видит копию из стора. */
  const storeBackedCtx = (initial: GrantSession) => {
    const store = grantStore(initial);
    const mutateCalls: Array<{ sessionId: string; touchUpdatedAt?: boolean }> = [];
    const publish = vi.fn();
    const ctx = {
      _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
      _sessionManager: { mutateMeta: fakeMutateMeta(store, mutateCalls) },
      _eventBus: { publish },
    };
    return { ctx, store, mutateCalls, publish };
  };

  it('файловый тул: два пути из одного устаревшего снимка — оба правила в сессии', async () => {
    const session = baseSession();
    const { ctx, store, mutateCalls } = storeBackedCtx(session);

    const first = await grantSessionToolAllow(
      asSource(ctx),
      asSession(session),
      'read_file',
      { file_path: 'a.txt' },
      '/workspace/project',
    );
    // Второй вызов идёт с **тем же** объектом `session` (снимок до первого лока).
    const second = await grantSessionToolAllow(
      asSource(ctx),
      asSession(session),
      'read_file',
      { file_path: 'b.txt' },
      '/workspace/project',
    );

    const expected = {
      '/workspace/project/a.txt': 'allow',
      '/workspace/project/b.txt': 'allow',
    };
    expect(first.rules.read_file).toEqual({ '/workspace/project/a.txt': 'allow' });
    expect(second.rules.read_file).toEqual(expected);
    // В хранилище — оба пути, второй грант первый не затёр.
    expect(store.get('s1')!.settings.permission.rules.read_file).toEqual(expected);
    expect(mutateCalls).toHaveLength(2);
    // Время сессии не двигается: грант — служебная правка прав.
    expect(mutateCalls.every((c) => c.touchUpdatedAt === false)).toBe(true);
    // Сам снимок вызывающего не мутирован (правило живёт в сторе).
    expect(session.settings.permission.rules.read_file).toBeUndefined();
  });

  it('shell: два каталога из одного устаревшего снимка — оба правила в сессии', async () => {
    const session = baseSession();
    const { ctx, store } = storeBackedCtx(session);

    const first = await grantSessionToolAllow(
      asSource(ctx),
      asSession(session),
      'execute_shell',
      { command: 'grep -l x a/*.js' },
      '/workspace/project',
      { params: { path: 'a/*.js' }, askKind: 'dynamic' },
    );
    const second = await grantSessionToolAllow(
      asSource(ctx),
      asSession(session),
      'execute_shell',
      { command: 'grep -l x b/*.js' },
      '/workspace/project',
      { params: { path: 'b/*.js' }, askKind: 'dynamic' },
    );

    const expected = {
      '/workspace/project/a': 'allow',
      '/workspace/project/a/*': 'allow',
      '/workspace/project/b': 'allow',
      '/workspace/project/b/*': 'allow',
    };
    expect(first.rules.external_directory).toEqual({
      '/workspace/project/a': 'allow',
      '/workspace/project/a/*': 'allow',
    });
    expect(second.rules.external_directory).toEqual(expected);
    expect(store.get('s1')!.settings.permission.rules.external_directory).toEqual(expected);
    // Командный паттерн по-прежнему не выдаётся.
    expect(store.get('s1')!.settings.permission.rules.execute_shell).toBeUndefined();
  });
});

/**
 * UX-инвариант ADR-029: «Разрешить в сессии» предлагается только тогда, когда
 * **записываемое** правило действительно снимает этот ask, иначе человек
 * подтверждает одно и то же бесконечно (цикл одобрений).
 *
 * Тест проходит полный круг на формах ask'ов, для которых грант предлагается
 * (`external`/`dynamic`): проверка → план гранта (тот же вызов
 * `shellGrantPlan`, что и в карточке) → выдача гранта (`_grantSessionToolAllow`,
 * который пишет правило) → повторная проверка той же команды = `allow`.
 */
describe('UX-инвариант: предложенный грант снимает тот же ask', () => {
  type ShellCheckInput = Parameters<PermissionEvaluator['check']>[0];

  const evaluate = (config: PermissionConfig, input: ShellCheckInput) =>
    new PermissionEvaluator(config).check(input);

  it('external/dynamic: записанный грант снимает ask, пустой план — гранта нет', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'synth-inv-ws-'));
    const outside = await mkdtemp(join(tmpdir(), 'synth-inv-out-'));
    const many = join(outside, 'many');
    try {
      await mkdir(join(outside, 'files'), { recursive: true });
      await writeFile(join(outside, 'files', 'a.txt'), 'x');
      await mkdir(join(outside, 'dirs', 'd1'), { recursive: true });
      await mkdir(join(outside, 'dirs', 'd2'), { recursive: true });
      await mkdir(many, { recursive: true });
      // Больше лимита раскрытия glob'а — детерминированный `dynamic`-ask.
      for (let i = 0; i < 2100; i += 1) await writeFile(join(many, `f${i}.txt`), '');

      const cases: Array<[string, string]> = [
        ['внешний литерал-файл', `cat ${join(outside, 'files', 'a.txt')}`],
        ['внешний литерал-каталог', `ls ${outside}/files`],
        ['внешний glob: совпадения — файлы', `ls ${outside}/files/*.txt`],
        ['внешний glob: совпадения — каталоги', `ls ${outside}/dirs/*`],
        ['dynamic: каталог не раскрывается', `ls ${many}/*.txt`],
        ['dynamic: база — цель `cd`', `cd ${many}; ls *.txt`],
      ];

      for (const [label, command] of cases) {
        const input: ShellCheckInput = {
          toolName: 'execute_shell',
          params: { command },
          workingDir: ws,
          sessionMode: 'act',
          planMode: 'auto',
          planApproved: false,
          shellPolicy: SHELL_POLICY,
        };
        const decision = evaluate({ rules: {}, askTimeoutMs: 30_000 }, input);
        expect(decision.action, label).toBe('ask');
        expect(['external', 'dynamic'], label).toContain(decision.askKind);

        // План — как в оркестраторе (карточка подтверждения).
        const plan = shellGrantPlan(command, {
          params: decision.params,
          askKind: decision.askKind,
          ...(decision.askPaths ? { paths: decision.askPaths } : {}),
        }, { cwd: ws });
        // Грант предлагается (иначе карточка показала бы только «Только один раз»).
        expect(plan.directories.length, label).toBeGreaterThan(0);

        const session: GrantSession = {
          id: 's1',
          ownerId: 'user1',
          settings: { permission: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig },
        };
        const ctx = {
          _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
          _sessionManager: { mutateMeta: fakeMutateMeta(grantStore(session)) },
          _eventBus: { publish: () => {} },
                    };
        const config = await grantSessionToolAllow(
          asSource(ctx),
          asSession(session),
          'execute_shell',
          { command },
          ws,
          {
            params: decision.params,
            askKind: decision.askKind,
            ...(decision.askPaths ? { paths: decision.askPaths } : {}),
          },
        );

        // То же правило, что записано в сессию, снимает ask.
        expect(evaluate(config, input).action, label).toBe('allow');
      }
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});

/**
 * ADR-029: метаданные сессионных allow-правил (`settings.permissionRuleMeta`) —
 * автор и время выдачи пишутся той же точечной мутацией (`mutateMeta`), что и
 * сами правила; родительская сессия получает их вместе с правилами.
 */
describe('метаданные сессионных allow-правил при гранте (ADR-029)', () => {
  const baseSession = (): GrantSession => ({
    id: 's1',
    ownerId: 'user1',
    settings: { permission: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig },
  });

  const makeCtx = (store: GrantStore) => ({
    _permissionConfig: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig,
    _sessionManager: { mutateMeta: fakeMutateMeta(store) },
    _eventBus: { publish: () => {} },
  });

  it('файловый тул с путями → записи по каждому пути; повторный грант сохраняет первую', async () => {
    const session = baseSession();
    const store = grantStore(session);
    const ctx = makeCtx(store);

    await grantSessionToolAllow(
      asSource(ctx), asSession(session), 'read_file', { file_path: 'a.txt' }, '/workspace/project',
    );
    const first = store.get('s1')!.settings.permissionRuleMeta!;
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      tool: 'read_file',
      pattern: '/workspace/project/a.txt',
      by: 'user1',
    });
    expect(Number.isNaN(Date.parse(first[0]!.at))).toBe(false);

    await grantSessionToolAllow(
      asSource(ctx), asSession(session), 'read_file', { file_path: 'b.txt' }, '/workspace/project',
    );
    const second = store.get('s1')!.settings.permissionRuleMeta!;
    expect(second).toHaveLength(2);
    expect(second.find((m) => m.pattern === '/workspace/project/a.txt')).toEqual(first[0]);
    expect(second.find((m) => m.pattern === '/workspace/project/b.txt')).toMatchObject({
      tool: 'read_file',
      by: 'user1',
    });
  });

  it('тул без путей (tool-wide) → запись без pattern', async () => {
    const session = baseSession();
    const store = grantStore(session);
    const config = await grantSessionToolAllow(
      asSource(makeCtx(store)), asSession(session), 'custom_tool', {}, '/workspace/project',
    );
    expect(config.rules.custom_tool).toBe('allow');
    const meta = store.get('s1')!.settings.permissionRuleMeta!;
    expect(meta).toHaveLength(1);
    expect(meta[0]).toMatchObject({ tool: 'custom_tool', by: 'user1' });
    expect(meta[0]!.pattern).toBeUndefined();
  });

  it('shell-грант каталогом → записи external_directory (каталог и <dir>/*)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synth-grant-meta-'));
    try {
      const session = baseSession();
      const store = grantStore(session);
      const command = `cd ${root}; grep -l "н" *.js | head -20`;
      await grantSessionToolAllow(
        asSource(makeCtx(store)),
        asSession(session),
        'execute_shell',
        { command },
        '/workspace/project',
        { params: { path: '*.js' }, askKind: 'dynamic' },
      );
      const meta = store.get('s1')!.settings.permissionRuleMeta!;
      expect(meta).toHaveLength(2);
      expect(meta).toContainEqual(
        expect.objectContaining({ tool: 'external_directory', pattern: root, by: 'user1' }),
      );
      expect(meta).toContainEqual(
        expect.objectContaining({ tool: 'external_directory', pattern: `${root}/*`, by: 'user1' }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('actor (решивший человек для восстановленного ожидания) попадает в by', async () => {
    const session = baseSession();
    const store = grantStore(session);
    await grantSessionToolAllow(
      asSource(makeCtx(store)),
      asSession(session),
      'custom_tool',
      {},
      '/workspace/project',
      undefined,
      'decider',
    );
    expect(store.get('s1')!.settings.permissionRuleMeta).toEqual([
      expect.objectContaining({ tool: 'custom_tool', by: 'decider' }),
    ]);
  });

  it('родительская сессия получает и правила, и мету', async () => {
    const parent: GrantSession = {
      id: 'p1',
      ownerId: 'owner1',
      settings: { permission: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig },
    };
    const child: GrantSession = {
      id: 'c1',
      ownerId: 'owner1',
      parentId: 'p1',
      settings: { permission: { rules: {}, askTimeoutMs: 30_000 } as PermissionConfig },
    };
    const store: GrantStore = new Map([
      ['p1', structuredClone(parent)],
      ['c1', structuredClone(child)],
    ]);
    await grantSessionToolAllow(
      asSource(makeCtx(store)),
      asSession(child),
      'read_file',
      { file_path: 'a.txt' },
      '/workspace/project',
    );
    for (const id of ['c1', 'p1']) {
      expect(store.get(id)!.settings.permissionRuleMeta).toEqual([
        expect.objectContaining({
          tool: 'read_file',
          pattern: '/workspace/project/a.txt',
          by: 'owner1',
        }),
      ]);
    }
  });
});
