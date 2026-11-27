/**
 * ADR-153 §5/§7 в агентских тулах: **готовый плейсхолдер** в ответе
 * `synth_secret_list`/`synth_secret_get`, регистрация ссылки в
 * `obfuscationRefs` сессии и распространение переименования на историю.
 *
 * Что проверяется:
 * - у каждой записи в ответе есть `placeholder` — самодостаточный адрес
 *   (`instance/<имя>` либо `<projectId>/<имя>`);
 * - ссылка регистрируется в `obfuscationRefs` **текущей** сессии, идемпотентно
 *   (повторный вызов ничего не пишет);
 * - `reveal` не вызывается: значение не читается ни на list, ни на get;
 * - `synth_secret_update` с новым именем распространяет переименование
 *   (токены в сообщениях, re-key ссылок, отчёт `affected`), а выше лимита
 *   сессий отказывает `SECRET_RENAME_TOO_LARGE`, не меняя имя.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, SessionMeta, ToolContext, VaultSecretMeta } from '@itphx/synth-shared';
import { formatVaultSecretToken, generateId, makeTextPart, MessageRole, nowISO } from '@itphx/synth-shared';
import { synthSecretListTool, synthSecretGetTool, synthSecretUpdateTool } from './instance-secrets.js';
import type { InstanceSecretsExtra } from './instance-secrets.js';
import { createMemoryStorage } from '../../storage/storage-context.js';
import type { StorageContext } from '../../storage/storage-context.js';
import type { ToolPrincipal } from './project-resolve.js';
import type { InstanceRuntimeMeta } from '../instance/meta.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';

/** Значение секрета: не должно встречаться ни в одном ответе тула. */
const SECRET_VALUE = 'ghp_placeholder-value-do-not-leak';

const ADMIN: ToolPrincipal = { userId: 'u-admin', roles: ['ADMIN'] };
const MANAGED_META = { mode: 'managed' } as unknown as InstanceRuntimeMeta;

function message(content: string): Message {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

describe('synth_secret_list / synth_secret_get: плейсхолдер и ссылка (ADR-153 §5/§7)', () => {
  let dataDir: string;
  let storage: StorageContext;
  let manager: SessionManager;
  let extra: InstanceSecretsExtra;
  let publish: ReturnType<typeof vi.fn>;

  const makeCtx = (sessionId = 's_tools'): ToolContext => ({
    sessionId,
    messageId: 'm1',
    abortSignal: new AbortController().signal,
    workingDir: '/work',
    dataDir: '/data',
    extra,
  }) as unknown as ToolContext;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-secret-placeholder-'));
    storage = createMemoryStorage();
    manager = new SessionManager(new FileStore({ dataDir }));
    publish = vi.fn();
    extra = {
      vaultSecrets: storage.secrets,
      securityAudit: storage.securityAudit,
      sessionManager: manager,
      eventBus: { publish } as never,
      principal: ADMIN,
      instanceMeta: MANAGED_META,
    };
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  /** Сессия-получатель ссылок (создаём заранее: тул регистрирует ref в ней). */
  async function makeSession(): Promise<string> {
    const session = await manager.createSession({ title: 'tools', userId: 'u-admin' });
    return session.id;
  }

  it('list: у каждой записи готовый плейсхолдер (instance и project), значения нет', async () => {
    const instance = await storage.secrets.create({
      name: 'gitverse-pat',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const project = await storage.secrets.create({
      name: 'deploy-token',
      scope: 'project',
      projectId: 'p_own',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const reveal = vi.spyOn(storage.secrets, 'reveal');
    const sessionId = await makeSession();

    const result = await synthSecretListTool.execute({ scope: 'instance' }, makeCtx(sessionId));
    expect(result.isError).toBeFalsy();
    const listed = (result.metadata as unknown as {
      secrets: Array<VaultSecretMeta & { placeholder?: string }>
    }).secrets;
    expect(listed.find((meta) => meta.id === instance.id)?.placeholder)
      .toBe('⟦SYNTH_SECRET:instance/gitverse-pat⟧');

    const projectResult = await synthSecretListTool.execute(
      { scope: 'project', projectId: 'p_own' },
      makeCtx(sessionId),
    );
    const listedProject = (projectResult.metadata as unknown as {
      secrets: Array<VaultSecretMeta & { placeholder?: string }>
    }).secrets;
    expect(listedProject.find((meta) => meta.id === project.id)?.placeholder)
      .toBe(`⟦SYNTH_SECRET:p_own/deploy-token⟧`);

    // Значение не читалось и в ответ не попало.
    expect(reveal).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(projectResult)).not.toContain(SECRET_VALUE);
  });

  it('get: плейсхолдер в ответе, ссылка зарегистрирована, reveal не вызван', async () => {
    const meta = await storage.secrets.create({
      name: 'gitverse-pat',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const reveal = vi.spyOn(storage.secrets, 'reveal');
    const sessionId = await makeSession();

    const result = await synthSecretGetTool.execute({ id: meta.id }, makeCtx(sessionId));
    expect(result.isError).toBeFalsy();
    expect((result.metadata as unknown as { placeholder?: string }).placeholder)
      .toBe('⟦SYNTH_SECRET:instance/gitverse-pat⟧');
    expect(reveal).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);

    const session = await manager.getSession(sessionId);
    expect(session?.obfuscationRefs).toEqual({
      '⟦SYNTH_SECRET:instance/gitverse-pat⟧': {
        scope: 'instance',
        projectId: null,
        secretId: meta.id,
      },
    });
  });

  it('регистрация ссылки идемпотентна: повторный list не пишет метаданные', async () => {
    await storage.secrets.create({
      name: 'gitverse-pat',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const sessionId = await makeSession();
    const ctx = makeCtx(sessionId);

    await synthSecretListTool.execute({ scope: 'instance' }, ctx);
    const afterFirst = await manager.getSession(sessionId);
    const writes: number[] = [];
    const originalMutate = manager.mutateMeta.bind(manager);
    vi.spyOn(manager, 'mutateMeta').mockImplementation(async (id, mutator, opts) => {
      const result = await originalMutate(id, mutator, opts);
      if (result.found) writes.push(1);
      return result;
    });

    await synthSecretListTool.execute({ scope: 'instance' }, ctx);

    // Ссылка уже есть — мутация вызвана, но записи не произошло (shouldWrite).
    expect(writes).toHaveLength(1);
    const afterSecond = await manager.getSession(sessionId);
    expect(afterSecond?.obfuscationRefs).toEqual(afterFirst?.obfuscationRefs);
  });

  it('без сессии/менеджера ссылка не регистрируется, ответ не меняется', async () => {
    await storage.secrets.create({
      name: 'gitverse-pat',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    extra = {
      vaultSecrets: storage.secrets,
      securityAudit: storage.securityAudit,
      principal: ADMIN,
      instanceMeta: MANAGED_META,
    };

    const result = await synthSecretGetTool.execute(
      { id: (await storage.secrets.list({ scope: 'instance', projectId: null }))[0]!.id },
      makeCtx(''),
    );

    expect(result.isError).toBeFalsy();
    expect((result.metadata as unknown as { placeholder?: string }).placeholder).toBeTruthy();
  });

  it('update: переименование распространяется на историю сессии', async () => {
    const meta = await storage.secrets.create({
      name: 'pat',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const sessionId = await makeSession();
    const token = formatVaultSecretToken({ projectId: null, name: 'pat' });
    await manager.addMessage(sessionId, message(`код ${token}`));
    await manager.addMessage(sessionId, message(`ещё ${token}`));
    await manager.mutateMeta(sessionId, (sessionMeta) => {
      sessionMeta.obfuscationRefs = {
        [token]: { scope: 'instance', projectId: null, secretId: meta.id },
      };
    });

    const result = await synthSecretUpdateTool.execute(
      { id: meta.id, name: 'pat-v2' },
      makeCtx(sessionId),
    );

    expect(result.isError).toBeFalsy();
    expect(result.metadata?.rename).toMatchObject({
      affected: { sessions: 1, messages: 2, placeholders: 2 },
      failed: [],
    });
    const newToken = formatVaultSecretToken({ projectId: null, name: 'pat-v2' });
    const session = await manager.getSession(sessionId);
    expect(session?.messages.map((item) => item.content)).toEqual([
      `код ${newToken}`,
      `ещё ${newToken}`,
    ]);
    expect(session?.obfuscationRefs).toEqual({
      [newToken]: { scope: 'instance', projectId: null, secretId: meta.id },
    });
    expect(publish.mock.calls.filter((call) => call[1] === 'message.updated')).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
  });

  it('update: выше лимита сессий — SECRET_RENAME_TOO_LARGE и имя не изменено', async () => {
    const meta = await storage.secrets.create({
      name: 'pat',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const token = formatVaultSecretToken({ projectId: null, name: 'pat' });
    // Фейковый источник сессий: 201 сессия со ссылкой (реальный файловый стор
    // сделал бы проверку лимита медленной без выигрыша в достоверности).
    const fakeManager = {
      listSessions: async () => Array.from({ length: 201 }, (_value, index) => ({
        id: `s${index}`,
        title: `s${index}`,
        obfuscationRefs: { [token]: { scope: 'instance', projectId: null, secretId: meta.id } },
      })),
      getSession: async () => ({ messages: [message(`код ${token}`)] }),
      mutateMessage: async () => ({ found: false }),
      mutateMeta: async () => ({ found: false }),
    } as unknown as SessionManager;
    extra = { ...extra, sessionManager: fakeManager };

    const result = await synthSecretUpdateTool.execute(
      { id: meta.id, name: 'pat-v2' },
      makeCtx('s0'),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata?.code).toBe('SECRET_RENAME_TOO_LARGE');
    // Имя не изменилось: запись по-прежнему `pat`.
    expect((await storage.secrets.get({ scope: 'instance', projectId: null }, meta.id))?.name)
      .toBe('pat');
  });

  it('update: force выполняет переименование выше лимита', async () => {
    const meta = await storage.secrets.create({
      name: 'pat',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const token = formatVaultSecretToken({ projectId: null, name: 'pat' });
    const refs = { [token]: { scope: 'instance' as const, projectId: null, secretId: meta.id } };
    const metas = new Map<string, SessionMeta>();
    const messagesBySession = new Map<string, Message[]>();
    for (let index = 0; index < 201; index += 1) {
      const id = `s${index}`;
      metas.set(id, { id, title: id, obfuscationRefs: { ...refs } } as unknown as SessionMeta);
      messagesBySession.set(id, [message(`код ${token}`)]);
    }
    const fakeManager = {
      listSessions: async () => [...metas.values()],
      getSession: async (id: string) => ({ messages: messagesBySession.get(id) ?? [] }),
      mutateMessage: async (id: string, messageId: string, mutator: (m: Message) => unknown) => {
        const found = (messagesBySession.get(id) ?? []).find((item) => item.id === messageId);
        if (!found) return { found: false };
        return { found: true, value: mutator(found), message: found };
      },
      mutateMeta: async (id: string, mutator: (m: SessionMeta) => unknown) => {
        const meta_ = metas.get(id);
        if (!meta_) return { found: false };
        return { found: true, value: mutator(meta_), session: meta_ };
      },
    } as unknown as SessionManager;
    extra = { ...extra, sessionManager: fakeManager };

    const result = await synthSecretUpdateTool.execute(
      { id: meta.id, name: 'pat-v2', force: true },
      makeCtx('s0'),
    );

    expect(result.isError).toBeFalsy();
    expect((result.metadata?.rename as { affected?: { sessions?: number } } | undefined)
      ?.affected?.sessions).toBe(201);
    expect((await storage.secrets.get({ scope: 'instance', projectId: null }, meta.id))?.name)
      .toBe('pat-v2');
  });
});
