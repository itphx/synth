/**
 * ADR-153 §6: **проектные секреты переезжают вместе с сессией**.
 *
 * Что проверяется (точка вызова — `SessionMoveService`, ADR-142):
 * - запись исходного проекта копируется в целевой, ссылки сессии переводятся на
 *   неё (`projectId`/`secretId`), токены в сообщениях получают новый адрес,
 *   эффект `secret.copied` попадает в `effects[]` события `session.moved`;
 * - совпадение отпечатка (`sha256` материала) — запись **переиспользуется**
 *   (`reused`), дубля нет;
 * - конфликт имени с другим материалом — копия с суффиксом (`renamed`) и
 *   переписанные токены;
 * - нет прав (`use`/`create`) — перенос отклонён **до** изменений
 *   (`SECRET_TRANSFER_FORBIDDEN`): ни записи, ни правки сообщений;
 * - `instance`-секреты не копируются;
 * - токен в тексте **без ссылки** в `obfuscationRefs` не переносится
 *   (осознанное ограничение ADR-153 §5);
 * - значения секрета нет ни в эффектах, ни в журнале.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, ObfuscationSecretRef } from '@itphx/synth-shared';
import { formatVaultSecretToken, generateId, makeTextPart, MessageRole, nowISO } from '@itphx/synth-shared';
import { SessionManager } from './manager.js';
import { FileStore } from '../storage/file-store.js';
import { MemoryVaultSecretRepository } from '../storage/memory/vault-secrets.js';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import { SECRET_TRANSFER_FORBIDDEN, SecretTransferError, SecretTransferService } from './secret-transfer.js';
import { SessionMoveService } from './move-service.js';
import type { EventBus } from '../events/bus.js';

/** Значение проектного секрета: не должно встречаться в отчётах. */
const SECRET_VALUE = 'ghp_transfer-value-do-not-leak';
const OTHER_VALUE = 'ghp_transfer-other-do-not-leak';

const P1 = 'p_src';
const P2 = 'p_dst';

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

describe('SecretTransferService (ADR-153 §6)', () => {
  let dataDir: string;
  let manager: SessionManager;
  let secrets: MemoryVaultSecretRepository;
  let transfer: SecretTransferService;
  let move: SessionMoveService;
  let publish: ReturnType<typeof vi.fn>;
  let appendAudit: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-secret-transfer-'));
    manager = new SessionManager(new FileStore({ dataDir }));
    secrets = new MemoryVaultSecretRepository();
    publish = vi.fn();
    appendAudit = vi.fn(async () => undefined);
    transfer = new SecretTransferService({
      secrets,
      sessions: manager,
      eventBus: { publish } as unknown as EventBus,
      audit: { append: appendAudit } as never,
    });
    move = new SessionMoveService({
      sessionManager: manager,
      eventBus: { publish } as unknown as EventBus,
      audit: { append: appendAudit } as never,
      secretTransfer: transfer,
    });
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  /** Запись журнала (порт аудита — фейк, значения проверяются снаружи). */
  function auditText(): string {
    return JSON.stringify(appendAudit.mock.calls);
  }

  async function createSecret(
    projectId: string,
    name: string,
    value: string,
  ): Promise<{ id: string; name: string }> {
    const meta = await secrets.create({
      name,
      scope: 'project',
      projectId,
      kind: 'token',
      value,
      createdBy: 'local',
    });
    return { id: meta.id, name: meta.name };
  }

  /** Сессия в проекте с сообщением и ссылкой на запись vault. */
  async function makeSession(
    projectId: string,
    refs: Record<string, ObfuscationSecretRef>,
    text: string,
  ): Promise<string> {
    const session = await manager.createSession({ title: 'transfer', userId: 'u1' });
    await manager.mutateMeta(session.id, (meta) => {
      meta.projectId = projectId;
      meta.obfuscationRefs = refs;
    });
    await manager.addMessage(session.id, message(text));
    return session.id;
  }

  const refOf = (
    projectId: string,
    secretId: string,
    token: string,
  ): Record<string, ObfuscationSecretRef> => ({
    [token]: { scope: 'project', projectId, secretId },
  });

  it('перенос: копия записи в целевом проекте, ссылки и токены переведены, эффект в effects[]', async () => {
    const source = await createSecret(P1, 'pat', SECRET_VALUE);
    const token = formatVaultSecretToken({ projectId: P1, name: 'pat' });
    const sessionId = await makeSession(P1, refOf(P1, source.id, token), `деплой с ${token}`);

    const result = await move.move({ sessionId, targetProjectId: P2, actor: 'u-admin' });

    // Эффект переноса секрета — в общем `effects[]` (первым: до смены проекта).
    expect(result.effects[0]).toMatchObject({ kind: 'secret', action: 'copied', name: 'pat' });
    expect(result.effects.some((effect) => effect.kind === 'session' && effect.action === 'moved'))
      .toBe(true);

    // Запись создана в целевом проекте, материал тот же (значение читает только порт).
    const copied = await secrets.list({ scope: 'project', projectId: P2 });
    expect(copied).toHaveLength(1);
    expect(copied[0]?.name).toBe('pat');
    expect(copied[0]?.createdBy).toBe('u-admin');
    expect(await secrets.reveal({ scope: 'project', projectId: P2 }, copied[0]!.id))
      .toBe(SECRET_VALUE);
    // В исходном проекте запись осталась (перенос — копия, не перемещение).
    expect(await secrets.list({ scope: 'project', projectId: P1 })).toHaveLength(1);

    // Ссылки сессии переведены на целевую запись и её адрес.
    const session = await manager.getSession(sessionId);
    expect(session?.projectId).toBe(P2);
    const newToken = formatVaultSecretToken({ projectId: P2, name: 'pat' });
    expect(session?.obfuscationRefs).toEqual({
      [newToken]: { scope: 'project', projectId: P2, secretId: copied[0]!.id },
    });
    // Токен в сообщении тоже получил адрес целевого проекта.
    expect(session?.messages[0]?.content).toBe(`деплой с ${newToken}`);
    expect(JSON.stringify(session)).not.toContain(SECRET_VALUE);

    // Событие переписанного сообщения (инвариант 27).
    expect(publish.mock.calls.some((call) => call[1] === 'message.updated')).toBe(true);

    // Журнал: `use` исходной + `create` копии, с `reason: 'session_transfer'`, без значения.
    const auditActions = appendAudit.mock.calls.map(
      (call) => (call[0] as { action?: string }).action,
    );
    expect(auditActions).toContain('use');
    expect(auditActions).toContain('create');
    expect(auditText()).toContain('session_transfer');
    expect(auditText()).not.toContain(SECRET_VALUE);
  });

  it('совпадение отпечатка → запись переиспользована (reused), дубля нет', async () => {
    const source = await createSecret(P1, 'pat', SECRET_VALUE);
    const existing = await createSecret(P2, 'pat', SECRET_VALUE);
    const token = formatVaultSecretToken({ projectId: P1, name: 'pat' });
    const sessionId = await makeSession(P1, refOf(P1, source.id, token), `код ${token}`);

    const result = await move.move({ sessionId, targetProjectId: P2 });

    expect(result.effects[0]).toMatchObject({
      kind: 'secret',
      action: 'reused',
      id: existing.id,
      name: 'pat',
    });
    const target = await secrets.list({ scope: 'project', projectId: P2 });
    expect(target).toHaveLength(1);
    const session = await manager.getSession(sessionId);
    expect(Object.values(session?.obfuscationRefs ?? {})).toEqual([
      { scope: 'project', projectId: P2, secretId: existing.id },
    ]);
  });

  it('конфликт имени с другим материалом → копия с суффиксом (renamed) и новые токены', async () => {
    const source = await createSecret(P1, 'pat', SECRET_VALUE);
    await createSecret(P2, 'pat', OTHER_VALUE);
    const token = formatVaultSecretToken({ projectId: P1, name: 'pat' });
    const sessionId = await makeSession(P1, refOf(P1, source.id, token), `код ${token}`);

    const result = await move.move({ sessionId, targetProjectId: P2 });

    expect(result.effects[0]).toMatchObject({ kind: 'secret', action: 'renamed', name: 'pat-1' });
    const target = await secrets.list({ scope: 'project', projectId: P2 });
    expect(target.map((meta) => meta.name).sort()).toEqual(['pat', 'pat-1']);
    const renamed = target.find((meta) => meta.name === 'pat-1')!;
    expect(await secrets.reveal({ scope: 'project', projectId: P2 }, renamed.id))
      .toBe(SECRET_VALUE);

    const newToken = formatVaultSecretToken({ projectId: P2, name: 'pat-1' });
    const session = await manager.getSession(sessionId);
    expect(session?.obfuscationRefs).toEqual({
      [newToken]: { scope: 'project', projectId: P2, secretId: renamed.id },
    });
    expect(session?.messages[0]?.content).toBe(`код ${newToken}`);
  });

  it('нет права use на исходный секрет → отказ до изменений', async () => {
    const source = await createSecret(P1, 'pat', SECRET_VALUE);
    const token = formatVaultSecretToken({ projectId: P1, name: 'pat' });
    const sessionId = await makeSession(P1, refOf(P1, source.id, token), `код ${token}`);

    let error: unknown;
    try {
      await move.move({
        sessionId,
        targetProjectId: P2,
        secretPermissions: { canUse: async () => false },
      });
    } catch (err) {
      error = err;
    }

    expect(error).toMatchObject({ code: SECRET_TRANSFER_FORBIDDEN, status: 403 });
    // Ни одной мутации: сессия на месте, целевой проект пуст, сообщение цело.
    expect(await secrets.list({ scope: 'project', projectId: P2 })).toHaveLength(0);
    const session = await manager.getSession(sessionId);
    expect(session?.projectId).toBe(P1);
    expect(session?.messages[0]?.content).toBe(`код ${token}`);
    expect(JSON.stringify(error)).not.toContain(SECRET_VALUE);
  });

  it('нет права create в целевом проекте → отказ до изменений', async () => {
    const source = await createSecret(P1, 'pat', SECRET_VALUE);
    const token = formatVaultSecretToken({ projectId: P1, name: 'pat' });
    const sessionId = await makeSession(P1, refOf(P1, source.id, token), `код ${token}`);

    await expect(
      transfer.transfer({
        sessionIds: [sessionId],
        fromProjectId: P1,
        toProjectId: P2,
        permissions: { canCreateInProject: async () => false },
      }),
    ).rejects.toBeInstanceOf(SecretTransferError);

    expect(await secrets.list({ scope: 'project', projectId: P2 })).toHaveLength(0);
    expect((await manager.getSession(sessionId))?.projectId).toBe(P1);
  });

  it('instance-секреты не копируются (доступны и так)', async () => {
    const instance = await secrets.create({
      name: 'shared-token',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const token = formatVaultSecretToken({ projectId: null, name: instance.name });
    const sessionId = await makeSession(
      P1,
      { [token]: { scope: 'instance', projectId: null, secretId: instance.id } },
      `код ${token}`,
    );

    const result = await move.move({ sessionId, targetProjectId: P2 });

    expect(result.effects.some((effect) => effect.kind === 'secret')).toBe(false);
    expect(await secrets.list({ scope: 'project', projectId: P2 })).toHaveLength(0);
    // Ссылка на instance-запись и токен не изменились — адрес от проекта не зависит.
    const session = await manager.getSession(sessionId);
    expect(session?.obfuscationRefs).toEqual({
      [token]: { scope: 'instance', projectId: null, secretId: instance.id },
    });
    expect(session?.messages[0]?.content).toBe(`код ${token}`);
  });

  it('токен без ссылки в refs не переносится (осознанное ограничение)', async () => {
    const source = await createSecret(P1, 'pat', SECRET_VALUE);
    const token = formatVaultSecretToken({ projectId: P1, name: 'pat' });
    // Ссылки нет — только литерал в тексте.
    const sessionId = await makeSession(P1, {}, `код ${token}`);

    const result = await move.move({ sessionId, targetProjectId: P2 });

    expect(result.effects.some((effect) => effect.kind === 'secret')).toBe(false);
    expect(await secrets.list({ scope: 'project', projectId: P2 })).toHaveLength(0);
    expect((await manager.getSession(sessionId))?.messages[0]?.content).toBe(`код ${token}`);
    expect(source.id).toBeTruthy();
  });

  it('перенос в тот же проект не копирует записи (no-op)', async () => {
    const source = await createSecret(P1, 'pat', SECRET_VALUE);
    const token = formatVaultSecretToken({ projectId: P1, name: 'pat' });
    const sessionId = await makeSession(P1, refOf(P1, source.id, token), `код ${token}`);

    const result = await transfer.transfer({
      sessionIds: [sessionId],
      fromProjectId: P1,
      toProjectId: P1,
    });

    expect(result).toEqual({ effects: [], failed: [] });
    expect(await secrets.list({ scope: 'project', projectId: P1 })).toHaveLength(1);
  });

  it('сессии поддерева переносятся вместе с корнем', async () => {
    const source = await createSecret(P1, 'pat', SECRET_VALUE);
    const token = formatVaultSecretToken({ projectId: P1, name: 'pat' });
    const rootId = await makeSession(P1, {}, 'root');
    const child = await manager.createSession({ title: 'child', userId: 'u1', parentId: rootId });
    await manager.mutateMeta(child.id, (meta) => {
      meta.projectId = P1;
      meta.obfuscationRefs = refOf(P1, source.id, token);
    });
    await manager.addMessage(child.id, message(`код ${token}`));

    const result = await move.move({ sessionId: rootId, targetProjectId: P2 });

    expect(result.moved).toContain(child.id);
    expect(result.effects.some((effect) => effect.kind === 'secret' && effect.action === 'copied'))
      .toBe(true);
    const newToken = formatVaultSecretToken({ projectId: P2, name: 'pat' });
    const childAfter = await manager.getSession(child.id);
    expect(childAfter?.projectId).toBe(P2);
    expect(Object.keys(childAfter?.obfuscationRefs ?? {})).toEqual([newToken]);
    expect(childAfter?.messages[0]?.content).toBe(`код ${newToken}`);
  });
});

describe('SecretTransferService: нечего переносить', () => {
  it('порт без записей — пустой результат', async () => {
    const secrets: VaultSecretRepository = new MemoryVaultSecretRepository();
    const service = new SecretTransferService({
      secrets,
      sessions: {
        getSessionMeta: async () => ({ obfuscationRefs: {} }),
        getSession: async () => ({ messages: [] }),
        mutateMessage: async () => ({ found: false }),
        mutateMeta: async () => ({ found: false }),
      } as never,
    });
    await expect(
      service.transfer({ sessionIds: ['s1'], fromProjectId: 'a', toProjectId: 'b' }),
    ).resolves.toEqual({ effects: [], failed: [] });
  });
});
