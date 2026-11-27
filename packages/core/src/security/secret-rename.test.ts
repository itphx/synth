/**
 * ADR-153 §5: **переименование секрета распространяется на историю сессий**.
 *
 * Что проверяется:
 * - токен переписывается во **всех** сообщениях, где он встречается, точечными
 *   мутациями (`mutateMessage`), а не полной записью документа;
 * - ключи `obfuscationRefs` перекладываются на новый токен (`mutateMeta`);
 * - на каждое изменённое сообщение публикуется `message.updated` (инвариант 27);
 * - объём (`affected`) считается до изменений и совпадает с фактическим;
 * - повторный вызов — no-op с нулями (идемпотентность);
 * - выше `RENAME_MAX_SESSIONS` — отказ `SECRET_RENAME_TOO_LARGE` и **ни одной**
 *   правки (нужен `force`);
 * - сбой одной сессии не отменяет остальные и попадает в `failed[]`;
 * - значения секрета нет ни в ответе, ни в журнале.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, ObfuscationSecretRef, SessionMeta } from '@itphx/synth-shared';
import { formatVaultSecretToken, generateId, makeTextPart, MessageRole, nowISO } from '@itphx/synth-shared';
import {
  RENAME_MAX_SESSIONS,
  SECRET_RENAME_TOO_LARGE,
  SecretRenameError,
  SecretRenameService,
} from './secret-rename.js';
import type { RenameSessionHolder, SecretRenameSessions } from './secret-rename.js';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { MemoryVaultSecretRepository } from '../storage/memory/vault-secrets.js';

/** Значение секрета: не должно встречаться ни в ответе, ни в журнале. */
const SECRET_VALUE = 'ghp_rename-value-do-not-leak';

/** Сообщение с текстом (и дублем токена в `parts`, как у реальной истории). */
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

/** Запись журнала (фейк порта аудита): значения проверяются снаружи. */
interface AuditRow {
  scope?: string;
  action?: string;
  after?: Record<string, unknown>;
}

/**
 * Ссылка сессии на запись vault — как её пишет обфускатор: ключ `refs` — сам
 * токен, значение — адрес записи (без значения).
 */
function refOf(secretId: string, token: string): Record<string, ObfuscationSecretRef> {
  return { [token]: { scope: 'instance', projectId: null, secretId } };
}

/**
 * Фейковый источник сессий: метаданные + история в памяти.
 *
 * Нужен для проверок, где важно **считать вызовы точечных мутаций** и
 * имитировать сбой одной сессии (реальные 200+ сессий в файловом хранилище
 * сделали бы такой тест медленным без выигрыша в достоверности).
 */
class FakeSessions implements SecretRenameSessions {
  readonly metas = new Map<string, SessionMeta & { obfuscationRefs?: Record<string, ObfuscationSecretRef> }>();
  readonly messages = new Map<string, Message[]>();
  readonly mutateMessageCalls: string[] = [];
  readonly mutateMetaCalls: string[] = [];
  /** id сессии, мутация сообщения которой должна упасть. */
  failSession?: string;

  add(sessionId: string, refs: Record<string, ObfuscationSecretRef>, texts: string[]): void {
    this.metas.set(sessionId, {
      id: sessionId,
      title: sessionId,
      obfuscationRefs: refs,
    } as unknown as SessionMeta);
    this.messages.set(sessionId, texts.map((text) => message(text)));
  }

  async listSessions(): Promise<readonly RenameSessionHolder[]> {
    return [...this.metas.values()];
  }

  async getSession(sessionId: string): Promise<{ messages?: readonly Message[] } | null> {
    return this.messages.has(sessionId) ? { messages: this.messages.get(sessionId)! } : null;
  }

  async mutateMessage<T>(
    sessionId: string,
    messageId: string,
    mutator: (msg: Message) => T,
  ): Promise<{ found: false } | { found: true; value: T; message: Message }> {
    this.mutateMessageCalls.push(sessionId);
    if (this.failSession === sessionId) throw new Error('storage_failure');
    const list = this.messages.get(sessionId) ?? [];
    const found = list.find((item) => item.id === messageId);
    if (!found) return { found: false };
    const value = mutator(found);
    return { found: true, value, message: found };
  }

  async mutateMeta<T>(
    sessionId: string,
    mutator: (meta: SessionMeta) => T,
  ): Promise<{ found: false } | { found: true; value: T; session: SessionMeta }> {
    this.mutateMetaCalls.push(sessionId);
    const meta = this.metas.get(sessionId);
    if (!meta) return { found: false };
    const value = mutator(meta as unknown as SessionMeta);
    return { found: true, value, session: meta as unknown as SessionMeta };
  }

  refsOf(sessionId: string): Record<string, ObfuscationSecretRef> {
    return this.metas.get(sessionId)?.obfuscationRefs ?? {};
  }

  textOf(sessionId: string): string {
    return JSON.stringify(this.messages.get(sessionId) ?? []);
  }
}

describe('SecretRenameService (ADR-153 §5)', () => {
  const SECRET_ID = 'sec_rename_instance';
  const OLD_TOKEN = formatVaultSecretToken({ projectId: null, name: 'pat' });
  const NEW_TOKEN = formatVaultSecretToken({ projectId: null, name: 'pat-v2' });

  let publish: Array<{ sessionId: string; type: string; data?: Record<string, unknown> }>;
  let audit: AuditRow[];

  const makeService = (sessions: SecretRenameSessions): SecretRenameService =>
    new SecretRenameService({
      sessions,
      eventBus: {
        publish: (sessionId, type, data) => {
          publish.push({ sessionId, type, ...(data ? { data } : {}) });
        },
      },
      audit: {
        append: async (entry: unknown) => {
          audit.push(entry as AuditRow);
        },
      } as never,
    });

  beforeEach(() => {
    publish = [];
    audit = [];
  });

  it('переписывает токен во всех сообщениях, re-key ссылок, событие и объём', async () => {
    const sessions = new FakeSessions();
    sessions.add('s1', refOf(SECRET_ID, OLD_TOKEN), [
      `первое: ${OLD_TOKEN}`,
      `второе: ${OLD_TOKEN} и ещё раз ${OLD_TOKEN}`,
      'без токена',
    ]);
    const service = makeService(sessions);

    const result = await service.propagate({
      scope: 'instance',
      projectId: null,
      secretId: SECRET_ID,
      fromName: 'pat',
      toName: 'pat-v2',
      actor: 'u-admin',
    });

    expect(result.affected).toEqual({ sessions: 1, messages: 2, placeholders: 2 });
    expect(result.failed).toEqual([]);

    // Токены переписаны в обоих затронутых сообщениях (третье — не тронуто).
    const messages = sessions.messages.get('s1')!;
    expect(messages[0]!.content).toBe(`первое: ${NEW_TOKEN}`);
    expect(messages[1]!.content).toBe(`второе: ${NEW_TOKEN} и ещё раз ${NEW_TOKEN}`);
    expect(messages[2]!.content).toBe('без токена');
    // Дубль токена в `parts` переписан тем же проходом.
    expect(JSON.stringify(messages[0]!.parts)).toContain(NEW_TOKEN);
    expect(sessions.textOf('s1')).not.toContain(OLD_TOKEN);

    // Ссылки: старый ключ исчез, новый адресует ту же запись.
    const refs = sessions.refsOf('s1');
    expect(Object.keys(refs)).toEqual([NEW_TOKEN]);
    expect(refs[NEW_TOKEN]).toEqual({ scope: 'instance', projectId: null, secretId: SECRET_ID });

    // События — по одному на изменённое сообщение.
    const updated = publish.filter((event) => event.type === 'message.updated');
    expect(updated).toHaveLength(2);
    expect(updated.every((event) => event.sessionId === 's1')).toBe(true);
    expect(updated.every((event) => typeof event.data?.message_id === 'string')).toBe(true);

    // Журнал: числа, имя, без значения.
    expect(audit).toHaveLength(1);
    expect(audit[0]?.scope).toBe('vault');
    expect(audit[0]?.action).toBe('update');
    expect(audit[0]?.after).toMatchObject({
      name: 'pat-v2',
      renamedPlaceholders: 2,
      sessions: 1,
      messages: 2,
      failed: 0,
    });
    expect(JSON.stringify({ result, audit })).not.toContain(SECRET_VALUE);
  });

  it('повторный вызов — no-op с нулями (идемпотентность)', async () => {
    const sessions = new FakeSessions();
    sessions.add('s1', refOf(SECRET_ID, OLD_TOKEN), [`код: ${OLD_TOKEN}`]);
    const service = makeService(sessions);

    await service.propagate({
      scope: 'instance',
      projectId: null,
      secretId: SECRET_ID,
      fromName: 'pat',
      toName: 'pat-v2',
    });
    publish = [];
    const second = await service.propagate({
      scope: 'instance',
      projectId: null,
      secretId: SECRET_ID,
      fromName: 'pat',
      toName: 'pat-v2',
    });

    expect(second.affected).toEqual({ sessions: 0, messages: 0, placeholders: 0 });
    expect(second.noop).toBe(true);
    expect(second.failed).toEqual([]);
    expect(publish).toEqual([]);
  });

  it(`объём выше лимита (${RENAME_MAX_SESSIONS}) → SECRET_RENAME_TOO_LARGE и ничего не изменено`, async () => {
    const sessions = new FakeSessions();
    for (let i = 0; i <= RENAME_MAX_SESSIONS; i += 1) {
      sessions.add(`s${i}`, refOf(SECRET_ID, OLD_TOKEN), [`код: ${OLD_TOKEN}`]);
    }
    const service = makeService(sessions);

    let error: SecretRenameError | undefined;
    try {
      await service.propagate({
        scope: 'instance',
        projectId: null,
        secretId: SECRET_ID,
        fromName: 'pat',
        toName: 'pat-v2',
      });
    } catch (err) {
      error = err as SecretRenameError;
    }

    expect(error).toBeInstanceOf(SecretRenameError);
    expect(error?.code).toBe(SECRET_RENAME_TOO_LARGE);
    expect(error?.status).toBe(409);
    expect(error?.details).toMatchObject({
      sessions: RENAME_MAX_SESSIONS + 1,
      messages: RENAME_MAX_SESSIONS + 1,
      limit: RENAME_MAX_SESSIONS,
    });
    // Ни одной мутации: отказ пришёл до изменений.
    expect(sessions.mutateMessageCalls).toEqual([]);
    expect(sessions.mutateMetaCalls).toEqual([]);
    expect(sessions.textOf('s0')).toContain(OLD_TOKEN);
  });

  it('force выполняет переименование без потолка', async () => {
    const sessions = new FakeSessions();
    for (let i = 0; i <= RENAME_MAX_SESSIONS; i += 1) {
      sessions.add(`s${i}`, refOf(SECRET_ID, OLD_TOKEN), [`код: ${OLD_TOKEN}`]);
    }
    const service = makeService(sessions);

    const result = await service.propagate({
      scope: 'instance',
      projectId: null,
      secretId: SECRET_ID,
      fromName: 'pat',
      toName: 'pat-v2',
      force: true,
    });

    expect(result.affected.sessions).toBe(RENAME_MAX_SESSIONS + 1);
    expect(sessions.textOf('s0')).toContain(NEW_TOKEN);
  });

  it('preview считает объём и признак превышения, не меняя документы', async () => {
    const sessions = new FakeSessions();
    sessions.add('s1', refOf(SECRET_ID, OLD_TOKEN), [`a ${OLD_TOKEN}`, `b ${OLD_TOKEN}`]);
    const service = makeService(sessions);

    const preview = await service.preview({
      scope: 'instance',
      projectId: null,
      secretId: SECRET_ID,
      fromName: 'pat',
      toName: 'pat-v2',
    });

    expect(preview).toEqual({
      sessions: 1,
      messages: 2,
      placeholders: 2,
      limit: RENAME_MAX_SESSIONS,
      tooLarge: false,
    });
    expect(sessions.mutateMessageCalls).toEqual([]);
    expect(sessions.mutateMetaCalls).toEqual([]);
  });

  it('сбой одной сессии → отчёт failed, остальные обновлены', async () => {
    const sessions = new FakeSessions();
    sessions.add('s_ok', refOf(SECRET_ID, OLD_TOKEN), [`a ${OLD_TOKEN}`]);
    sessions.add('s_bad', refOf(SECRET_ID, OLD_TOKEN), [`b ${OLD_TOKEN}`]);
    sessions.failSession = 's_bad';
    const service = makeService(sessions);

    const result = await service.propagate({
      scope: 'instance',
      projectId: null,
      secretId: SECRET_ID,
      fromName: 'pat',
      toName: 'pat-v2',
      actor: 'u-admin',
    });

    expect(result.affected.sessions).toBe(1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.sessionId).toBe('s_bad');
    expect(result.failed[0]?.reason).toBeTruthy();
    // Успешная сессия обновлена, провалившаяся — нет (её причина в отчёте).
    expect(sessions.textOf('s_ok')).toContain(NEW_TOKEN);
    expect(sessions.textOf('s_bad')).toContain(OLD_TOKEN);
    // Журнал фиксирует число сбоев (и не содержит значения).
    expect(audit[0]?.after).toMatchObject({ failed: 1, sessions: 1 });
    expect(JSON.stringify(audit)).not.toContain(SECRET_VALUE);
  });

  it('сессии без ссылки на запись не трогаются (поиск по метаданным)', async () => {
    const sessions = new FakeSessions();
    sessions.add('s_other', refOf('sec_other', OLD_TOKEN), [`чужой: ${OLD_TOKEN}`]);
    const service = makeService(sessions);

    const result = await service.propagate({
      scope: 'instance',
      projectId: null,
      secretId: SECRET_ID,
      fromName: 'pat',
      toName: 'pat-v2',
    });

    expect(result.affected).toEqual({ sessions: 0, messages: 0, placeholders: 0 });
    expect(sessions.mutateMessageCalls).toEqual([]);
    expect(sessions.textOf('s_other')).toContain(OLD_TOKEN);
  });

  it('legacy-номерной плейсхолдер не переписывается (имени в нём нет)', async () => {
    const sessions = new FakeSessions();
    const legacy = '⟦SYNTH_SECRET_1⟧';
    sessions.add('s1', { [legacy]: { scope: 'instance', projectId: null, secretId: SECRET_ID } }, [
      `код: ${legacy}`,
    ]);
    const service = makeService(sessions);

    const result = await service.propagate({
      scope: 'instance',
      projectId: null,
      secretId: SECRET_ID,
      fromName: 'pat',
      toName: 'pat-v2',
    });

    expect(result.affected).toEqual({ sessions: 0, messages: 0, placeholders: 0 });
    expect(sessions.textOf('s1')).toContain(legacy);
  });

  describe('интеграция с SessionManager: точечные мутации, история цела', () => {
    let dataDir: string;
    let manager: SessionManager;
    let secrets: MemoryVaultSecretRepository;

    beforeEach(async () => {
      dataDir = await mkdtemp(join(tmpdir(), 'synth-rename-'));
      manager = new SessionManager(new FileStore({ dataDir }));
      secrets = new MemoryVaultSecretRepository();
    });

    afterEach(async () => {
      await rm(dataDir, { recursive: true, force: true });
    });

    it('переписывает 3 сообщения сессии, не теряя остальную историю', async () => {
      const meta = await secrets.create({
        name: 'pat',
        scope: 'instance',
        kind: 'token',
        value: SECRET_VALUE,
        createdBy: 'local',
      });
      const session = await manager.createSession({ title: 'rename', userId: 'u1' });
      const token = formatVaultSecretToken({ projectId: null, name: meta.name });
      for (const text of [`раз ${token}`, 'без токена', `два ${token}`, `три ${token}`]) {
        await manager.addMessage(session.id, message(text));
      }
      await manager.mutateMeta(session.id, (sessionMeta) => {
        sessionMeta.obfuscationRefs = {
          [token]: { scope: 'instance', projectId: null, secretId: meta.id },
        };
      });
      const before = await manager.getSession(session.id);
      expect(before?.messages).toHaveLength(4);

      const service = new SecretRenameService({ sessions: manager });
      const result = await service.propagate({
        scope: 'instance',
        projectId: null,
        secretId: meta.id,
        fromName: meta.name,
        toName: 'pat-v2',
      });

      expect(result.affected).toEqual({ sessions: 1, messages: 3, placeholders: 3 });
      const after = await manager.getSession(session.id);
      // История цела: 4 сообщения на месте, порядок тот же, «без токена» не тронуто.
      expect(after?.messages.map((item) => item.content)).toEqual([
        'раз ⟦SYNTH_SECRET:instance/pat-v2⟧',
        'без токена',
        'два ⟦SYNTH_SECRET:instance/pat-v2⟧',
        'три ⟦SYNTH_SECRET:instance/pat-v2⟧',
      ]);
      expect(after?.obfuscationRefs).toEqual({
        '⟦SYNTH_SECRET:instance/pat-v2⟧': {
          scope: 'instance',
          projectId: null,
          secretId: meta.id,
        },
      });
      // Значение в документе сессии не появилось (и не появлялось).
      expect(JSON.stringify(after)).not.toContain(SECRET_VALUE);
    });
  });
});
