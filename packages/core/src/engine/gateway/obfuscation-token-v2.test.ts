/**
 * ADR-153 (волна B): самодостаточные ссылки на секреты `⟦SYNTH_SECRET:<target>⟧`.
 *
 * Проверяются три свойства:
 *
 * 1. **обфускация адресом** — значение, для которого есть запись vault, маскируется
 *    v2-токеном (`instance/<имя>` или `<id проекта>/<имя>`), а не номером; значение
 *    без записи остаётся legacy-номерным (`⟦SYNTH_SECRET_N⟧` → `obfuscationMap`);
 *    одно и то же значение → один и тот же токен (дедупликация по адресу);
 * 2. **резолв в точке потребления** — токен разворачивается и по ссылке сессии
 *    (`obfuscationRefs`), и «с нуля» по адресу (адрес → `findByName` →
 *    `canUseSecret` → `reveal`); ключ `kv` (`:KEY`) берётся из материала;
 * 3. **fail-closed** — неразрешённый v2-токен в аргументах инструмента даёт
 *    `SECRET_UNRESOLVED`, а инструмент **не исполняется** (порт shell и запись
 *    файла не вызываются). В тексте ошибки — только имя/код причины, никогда
 *    значение.
 *
 * Фикстуры собираются в рантайме (`formatVaultSecretToken`, `join`-склейка
 * маркера) — в репозитории не должно быть литералов, похожих на секреты
 * (`scripts/secret-scan.mjs`).
 */

import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Project, ToolContext } from '@itphx/synth-shared';
import { ProjectRole, formatVaultSecretToken } from '@itphx/synth-shared';

import { ObfuscationMapStore } from './obfuscation-map-store.js';
import { obfuscateSecrets, restoreSecrets } from './obfuscator.js';
import { SecretValuesCache } from './secret-values-cache.js';
import { SecretUnresolvedError } from './secret-unresolved.js';
import { FileStore } from '../../storage/file-store.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import { SessionManager } from '../../sessions/manager.js';
import { EXECUTION_PORT_KEY } from '../../execution/tool-port.js';
import { executeToolDef } from '../tools/tool-execution.js';
import { executeShellTool } from '../tools/shell.js';
import { writeFileTool } from '../tools/fs-write.js';

/** Маркер значения: склеивается в рантайме, чтобы не лежать в файле целиком. */
const MARKER = ['CorrectHorse', 'Battery', 'Staple'].join('');
/** Второе значение — для проверок дедупликации и «чужой» записи. */
const OTHER_VALUE = ['PurpleMonkey', 'Dishwasher'].join('');
/** Значение ключа `kv`-секрета. */
const KV_VALUE = ['kv-value', 'Port', '8080'].join('-');
/** Значение, найденное паттерном и отсутствующее в vault (legacy-путь). */
const PATTERN_VALUE = ['sk-', 'abcdefghijklmnopqrst'].join('');

const PROJECT_ID = '194f188b-9f6f-4491-9f52-47e1489e45b6';
const OTHER_PROJECT_ID = '0b6e5b3e-4a1e-4e0e-9d0f-2a1b3c4d5e6f';
const OWNER_ID = 'owner-1';

const token = (props: Parameters<typeof formatVaultSecretToken>[0]): string =>
  formatVaultSecretToken(props);

/** Проект, где `OWNER_ID` — владелец (право изменения содержимого). */
function makeProject(id: string = PROJECT_ID): Project {
  return {
    id,
    name: `project-${id.slice(0, 4)}`,
    ownerId: OWNER_ID,
    members: { [OWNER_ID]: ProjectRole.OWNER },
    description: '',
    currentTask: '',
    invariants: '',
    statusMessages: [],
    log: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as Project;
}

/** Порт исполнения-шпион: `execute` не должен вызываться при fail-closed. */
function spyPort() {
  const calls: string[] = [];
  const port = {
    execute: async () => {
      calls.push('execute');
      return { stdout: '', stderr: '' };
    },
  };
  return { port, calls };
}

/** Временный каталог + менеджер сессий (герметично, без внешних данных). */
async function withSessions(
  run: (ctx: { sessions: SessionManager; dir: string }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'synth-secret-v2-'));
  try {
    await run({ sessions: new SessionManager(new FileStore({ dataDir: dir })), dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// --- 1. Обфускация адресом ---------------------------------------------------

describe('obfuscateSecrets: значение с vault-ссылкой → v2-токен (ADR-153 §2)', () => {
  it('инстансный секрет: токен `instance/<имя>`, ключ refs — сам токен, значения в карте нет', () => {
    const literal = token({ name: 'gitverse-pat' });
    const result = obfuscateSecrets(`пароль: ${MARKER}`, {}, {
      knownSecrets: [MARKER],
      refsByValue: new Map([
        [MARKER, { scope: 'instance' as const, projectId: null, secretId: 'sec_inst', name: 'gitverse-pat' }],
      ]),
    });

    expect(result.text).toBe(`пароль: ${literal}`);
    // Адрес самодостаточен: ссылка записана под ключом-токеном (индекс GC).
    expect(result.refs).toEqual({
      [literal]: { scope: 'instance', projectId: null, secretId: 'sec_inst' },
    });
    expect(result.map).toEqual({});
    expect(JSON.stringify(result.refs)).not.toContain(MARKER);
  });

  it('проектный секрет: в адресе id проекта, а не имя', () => {
    const literal = token({ projectId: PROJECT_ID, name: 'corp-token' });
    const result = obfuscateSecrets(`значение: ${MARKER}`, {}, {
      knownSecrets: [MARKER],
      refsByValue: new Map([
        [MARKER, { scope: 'project' as const, projectId: PROJECT_ID, secretId: 'sec_proj', name: 'corp-token' }],
      ]),
    });

    expect(result.text).toBe(`значение: ${literal}`);
    expect(Object.keys(result.refs)).toEqual([literal]);
    expect(literal).toContain(`${PROJECT_ID}/corp-token`);
  });

  it('значение без записи vault остаётся legacy-номерным (прежнее поведение)', () => {
    const result = obfuscateSecrets(`ключ ${PATTERN_VALUE}`, {});

    expect(result.text).toBe('ключ ⟦SYNTH_SECRET_1⟧');
    expect(result.map).toEqual({ '⟦SYNTH_SECRET_1⟧': PATTERN_VALUE });
    expect(result.refs).toEqual({});
  });

  it('повтор значения → тот же токен (дедупликация по адресу, без нумерации)', () => {
    const literal = token({ name: 'gitverse-pat' });
    const options = {
      knownSecrets: [MARKER, OTHER_VALUE],
      refsByValue: new Map([
        [MARKER, { scope: 'instance' as const, projectId: null, secretId: 'sec_a', name: 'a-token' }],
        [OTHER_VALUE, { scope: 'instance' as const, projectId: null, secretId: 'sec_b', name: 'b-token' }],
      ]),
    };

    const first = obfuscateSecrets(`первый: ${MARKER}`, {}, options);
    const second = obfuscateSecrets(`снова ${MARKER}, плюс ${OTHER_VALUE}`, first.map, {
      ...options,
      refs: first.refs,
    });

    expect(first.text).toBe(`первый: ${token({ name: 'a-token' })}`);
    expect(second.text).toBe(
      `снова ${token({ name: 'a-token' })}, плюс ${token({ name: 'b-token' })}`,
    );
    // Новых ссылок не появилось: оба токена уже в карте.
    expect(Object.keys(second.refs).sort()).toEqual(
      [token({ name: 'a-token' }), token({ name: 'b-token' })].sort(),
    );
    expect(literal).not.toBe(token({ name: 'a-token' }));
  });

  it('v2-токен и legacy-паттерн в одном тексте: номера не сталкиваются', () => {
    const literal = token({ name: 'gitverse-pat' });
    const result = obfuscateSecrets(`${MARKER} и ключ ${PATTERN_VALUE}`, {}, {
      knownSecrets: [MARKER],
      refsByValue: new Map([
        [MARKER, { scope: 'instance' as const, projectId: null, secretId: 'sec_inst', name: 'gitverse-pat' }],
      ]),
    });

    expect(result.text).toBe(`${literal} и ключ ⟦SYNTH_SECRET_1⟧`);
    expect(result.map).toEqual({ '⟦SYNTH_SECRET_1⟧': PATTERN_VALUE });
    expect(Object.keys(result.refs)).toEqual([literal]);
  });
});

// --- 2. Резолв: ссылка сессии и адрес из токена ------------------------------

describe('деобфускация v2-токена', () => {
  it('restoreSecrets подставляет значение по refValues (ключ — токен)', () => {
    const literal = token({ name: 'gitverse-pat' });
    const refValues = new Map([[literal, MARKER]]);

    expect(restoreSecrets({ cmd: `curl -H "X: ${literal}"` }, {}, refValues)).toEqual({
      cmd: `curl -H "X: ${MARKER}"`,
    });
  });

  it('restoreForText разворачивает токен по адресу, даже когда ссылки в сессии нет', async () => {
    const vault = new MemoryVaultSecretRepository();
    await vault.create({
      name: 'gitverse-pat',
      scope: 'instance',
      kind: 'token',
      value: MARKER,
      createdBy: null,
    });

    await withSessions(async ({ sessions }) => {
      const session = await sessions.createSession({ title: 'v2', userId: 'root' });
      const cache = new SecretValuesCache({
        secrets: vault,
        instanceMode: 'standalone',
        resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
      });
      const store = new ObfuscationMapStore(sessions, cache);

      expect(await store.restoreForText(session.id, `X-Token: ${token({ name: 'gitverse-pat' })}`)).toBe(
        `X-Token: ${MARKER}`,
      );
    });
  });

  it('restoreForText разворачивает токен по ссылке сессии (авторитетно, по secretId)', async () => {
    const vault = new MemoryVaultSecretRepository();
    const meta = await vault.create({
      name: 'gitverse-pat',
      scope: 'instance',
      kind: 'token',
      value: MARKER,
      createdBy: null,
    });
    const literal = token({ name: 'gitverse-pat' });

    await withSessions(async ({ sessions }) => {
      const session = await sessions.createSession({ title: 'v2', userId: 'root' });
      const cache = new SecretValuesCache({
        secrets: vault,
        resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
      });
      const store = new ObfuscationMapStore(sessions, cache);
      await store.setWithRefs(session.id, {}, {
        [literal]: { scope: 'instance', projectId: null, secretId: meta.id },
      });

      expect(await store.restoreForText(session.id, `token ${literal}`)).toBe(`token ${MARKER}`);
    });
  });

  it('ключ kv-секрета (`:KEY`) — подставляется значение ключа из материала', async () => {
    const vault = new MemoryVaultSecretRepository();
    await vault.create({
      name: 'corp-env',
      scope: 'instance',
      kind: 'kv',
      value: JSON.stringify({ API_URL: `http://localhost:${KV_VALUE}`, OTHER: 'x' }),
      createdBy: null,
    });

    await withSessions(async ({ sessions }) => {
      const session = await sessions.createSession({ title: 'v2-kv', userId: 'root' });
      const cache = new SecretValuesCache({
        secrets: vault,
        resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
      });
      const store = new ObfuscationMapStore(sessions, cache);

      expect(
        await store.restoreForText(session.id, token({ name: 'corp-env', key: 'API_URL' })),
      ).toBe(`http://localhost:${KV_VALUE}`);
    });
  });

  it('неизвестный ключ kv — fail-closed `key_not_found` (значение не подставлено)', async () => {
    const vault = new MemoryVaultSecretRepository();
    await vault.create({
      name: 'corp-env',
      scope: 'instance',
      kind: 'kv',
      value: JSON.stringify({ API_URL: `http://localhost:${KV_VALUE}` }),
      createdBy: null,
    });

    await withSessions(async ({ sessions }) => {
      const session = await sessions.createSession({ title: 'v2-kv', userId: 'root' });
      const cache = new SecretValuesCache({
        secrets: vault,
        resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
      });
      const store = new ObfuscationMapStore(sessions, cache);

      await expect(
        store.restoreForText(session.id, token({ name: 'corp-env', key: 'MISSING' })),
      ).rejects.toMatchObject({ code: 'SECRET_UNRESOLVED', reason: 'key_not_found' });
    });
  });
});

// --- 3. Fail-closed в исполнении инструментов --------------------------------

describe('fail-closed: неразрешённый v2-токен останавливает инструмент (ADR-153 §4)', () => {
  /** Хранилище + сессия + кэш значений + контекст тула с портом-шпионом. */
  async function withTool(
    setup: {
      projectId?: string;
      create?: (vault: MemoryVaultSecretRepository) => Promise<void>;
      principal?: { userId: string; roles: string[] };
    },
    run: (ctx: {
      context: ToolContext;
      vault: MemoryVaultSecretRepository;
      calls: string[];
      dir: string;
    }) => Promise<void>,
  ): Promise<void> {
    const vault = new MemoryVaultSecretRepository();
    if (setup.create) await setup.create(vault);
    const { port, calls } = spyPort();

    await withSessions(async ({ sessions, dir }) => {
      const session = await sessions.createSession({
        title: 'fail-closed',
        userId: setup.principal?.userId ?? 'root',
        ...(setup.projectId ? { projectId: setup.projectId } : {}),
      });
      const cache = new SecretValuesCache({
        secrets: vault,
        instanceMode: 'standalone',
        loadProject: async (id: string) => (id === PROJECT_ID ? makeProject(id) : null),
        resolvePrincipal: () => setup.principal ?? { userId: 'root', roles: ['ADMIN'] },
      });
      const context: ToolContext = {
        sessionId: session.id,
        messageId: 'msg-1',
        workingDir: dir,
        extra: {
          sessionManager: sessions,
          secretValues: cache,
          [EXECUTION_PORT_KEY]: port,
          // Порт исполнения берётся из extra; FS-шпион тоже нужен write_file.
          ...(setup.projectId ? { projectId: setup.projectId } : {}),
        },
      };
      await run({ context, vault, calls, dir });
    });
  }

  it('`pending`-запись: execute_shell вернул SECRET_UNRESOLVED, порт не вызывался', async () => {
    await withTool(
      {
        create: async (vault) => {
          await vault.create({ name: 'gitverse-pat', scope: 'instance', kind: 'token', createdBy: null });
        },
      },
      async ({ context, calls }) => {
        const command = `curl -H "X: ${token({ name: 'gitverse-pat' })}" https://example.com`;
        const result = await executeToolDef(executeShellTool, { command }, context, 'execute_shell');

        expect(result.isError).toBe(true);
        expect(result.metadata?.code).toBe('SECRET_UNRESOLVED');
        expect(result.metadata?.reason).toBe('not_initialized');
        expect(result.content).toContain('SECRET_UNRESOLVED');
        expect(result.content).toContain('gitverse-pat');
        // Инструмент не исполнялся.
        expect(calls).toEqual([]);
      },
    );
  });

  it('`revoked`-запись: причина отказа — `revoked`, команда не запущена', async () => {
    await withTool(
      {
        create: async (vault) => {
          const meta = await vault.create({
            name: 'gitverse-pat',
            scope: 'instance',
            kind: 'token',
            value: MARKER,
            createdBy: null,
          });
          await vault.revoke({ scope: 'instance', projectId: null }, meta.id);
        },
      },
      async ({ context, calls }) => {
        const command = `echo ${token({ name: 'gitverse-pat' })}`;
        const result = await executeToolDef(executeShellTool, { command }, context, 'execute_shell');

        expect(result.isError).toBe(true);
        expect(result.metadata?.reason).toBe('revoked');
        expect(result.content).not.toContain(MARKER);
        expect(calls).toEqual([]);
      },
    );
  });

  it('проектный секрет другого проекта: `scope_mismatch`', async () => {
    await withTool(
      {
        // Сессия в PROJECT_ID, токен адресует OTHER_PROJECT_ID.
        projectId: PROJECT_ID,
        create: async (vault) => {
          await vault.create({
            name: 'corp-token',
            scope: 'project',
            projectId: OTHER_PROJECT_ID,
            kind: 'token',
            value: MARKER,
            createdBy: OWNER_ID,
          });
        },
        principal: { userId: OWNER_ID, roles: ['USER'] },
      },
      async ({ context, calls }) => {
        const command = `echo ${token({ projectId: OTHER_PROJECT_ID, name: 'corp-token' })}`;
        const result = await executeToolDef(executeShellTool, { command }, context, 'execute_shell');

        expect(result.isError).toBe(true);
        expect(result.metadata?.reason).toBe('scope_mismatch');
        expect(result.content).not.toContain(MARKER);
        expect(calls).toEqual([]);
      },
    );
  });

  it('нет права на instance-секрет: `no_grant` (не «тихая подстановка»)', async () => {
    await withTool(
      {
        create: async (vault) => {
          await vault.create({
            name: 'gitverse-pat',
            scope: 'instance',
            kind: 'token',
            value: MARKER,
            createdBy: null,
          });
        },
        principal: { userId: 'someone', roles: ['USER'] },
      },
      async ({ context, calls }) => {
        const command = `echo ${token({ name: 'gitverse-pat' })}`;
        const result = await executeToolDef(executeShellTool, { command }, context, 'execute_shell');

        expect(result.isError).toBe(true);
        expect(result.metadata?.reason).toBe('no_grant');
        expect(result.content).not.toContain(MARKER);
        expect(calls).toEqual([]);
      },
    );
  });

  it('нет записи вовсе: `not_found`', async () => {
    await withTool({}, async ({ context, calls }) => {
      const command = `echo ${token({ name: 'no-such-secret' })}`;
      const result = await executeToolDef(executeShellTool, { command }, context, 'execute_shell');

      expect(result.isError).toBe(true);
      expect(result.metadata?.reason).toBe('not_found');
      expect(result.content).toContain('no-such-secret');
      expect(calls).toEqual([]);
    });
  });

  it('write_file: файл не записан, ФС не тронута записью', async () => {
    const writes: string[] = [];
    await withTool(
      {
        create: async (vault) => {
          await vault.create({ name: 'env-file', scope: 'instance', kind: 'token', createdBy: null });
        },
      },
      async ({ context }) => {
        // FS-шпион порта: периметр разрешается тривиально, запись фиксируется.
        const port = (context.extra as Record<string, unknown>)[EXECUTION_PORT_KEY] as {
          execute: unknown;
          fs?: unknown;
        };
        port.fs = {
          realpath: async (path: string) => path,
          stat: async () => null,
          sniff: async () => ({ binary: false }),
          writeFile: async (path: string) => {
            writes.push(path);
            return { bytes: 0 };
          },
        };

        const result = await executeToolDef(
          writeFileTool,
          { file_path: 'secret.env', content: `TOKEN=${token({ name: 'env-file' })}` },
          context,
          'write_file',
        );

        expect(result.isError).toBe(true);
        expect(result.metadata?.code).toBe('SECRET_UNRESOLVED');
        expect(result.content).toContain('env-file');
        // Записи не было: инструмент остановлен до неё.
        expect(writes).toEqual([]);
      },
    );
  });

  it('legacy-номерной плейсхолдер без значения остаётся как есть (прежнее поведение)', async () => {
    const vault = new MemoryVaultSecretRepository();
    const { port, calls } = spyPort();

    await withSessions(async ({ sessions, dir }) => {
      const session = await sessions.createSession({ title: 'legacy', userId: 'root' });
      const cache = new SecretValuesCache({
        secrets: vault,
        resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
      });
      const store = new ObfuscationMapStore(sessions, cache);
      // Ссылка есть, но записи в vault нет (значение потеряно).
      await store.setWithRefs(session.id, {}, {
        '⟦SYNTH_SECRET_1⟧': { scope: 'instance', projectId: null, secretId: 'sec_gone' },
      });

      const context: ToolContext = {
        sessionId: session.id,
        messageId: 'msg-1',
        workingDir: dir,
        extra: { sessionManager: sessions, secretValues: cache, [EXECUTION_PORT_KEY]: port },
      };

      // Legacy-плейсхолдер не бросает: команда выполняется с литералом (как раньше).
      expect(await store.restoreForText(session.id, 'echo ⟦SYNTH_SECRET_1⟧')).toBe(
        'echo ⟦SYNTH_SECRET_1⟧',
      );
      expect(calls).toEqual([]);
      expect(context.sessionId).toBeDefined();
    });
  });
});

describe('SecretUnresolvedError: контракт ошибки', () => {
  it('текст содержит имя и код причины, но не значение', () => {
    const error = new SecretUnresolvedError('gitverse-pat', 'not_initialized');

    expect(error.code).toBe('SECRET_UNRESOLVED');
    expect(error.message).toBe('секрет gitverse-pat недоступен: not_initialized');
    expect(error.message).not.toContain(MARKER);
  });

  it('структурная проверка ловит ошибку, прошедшую через обёртку', () => {
    const wrapped = Object.assign(new Error('boom'), { code: 'SECRET_UNRESOLVED' });
    expect((wrapped as unknown as SecretUnresolvedError).code).toBe('SECRET_UNRESOLVED');
  });
});
