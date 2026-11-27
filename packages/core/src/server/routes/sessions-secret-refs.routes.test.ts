/**
 * ADR-126 §6 / ADR-153 §2–§4: приём промпта с ссылкой на секрет (`&имя`).
 *
 * Проверяем сквозной путь:
 * 1. `&имя` → в сохранённом `content` стоит **адрес** `⟦SYNTH_SECRET:…⟧`
 *    (значения в истории нет), ссылка записана в `Session.obfuscationRefs`,
 *    адрес — в `metadata.secretRefs`;
 * 2. сохранённый токен затем раскрывается на подстановке
 *    (`ObfuscationMapStore.restoreForText` → значение), а после `revoke` —
 *    fail-closed `SECRET_UNRESOLVED`;
 * 3. отказ резолва — `400` с машинным кодом и **без значения и фрагментов**.
 *
 * Значения фикстур собираются в рантайме (гейт `scripts/secret-scan.mjs`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatVaultSecretToken } from '@itphx/synth-shared';

import { createSessionRoutes } from './sessions.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import type { AuthKit } from '../../auth/local.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import { MemorySecurityAuditRepository } from '../../storage/memory/security-audit.js';
import { ObfuscationMapStore } from '../../engine/gateway/obfuscation-map-store.js';
import { createVaultSecretValueResolver } from '../../engine/gateway/secret-values-cache.js';
import { SecretUnresolvedError } from '../../engine/gateway/secret-unresolved.js';

function auth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => {
      await next();
    },
  } as unknown as AuthKit;
}

function queue() {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    stop: vi.fn(),
    createProcessor: vi.fn(),
    stopAll: vi.fn(),
    getRingBuffer: vi.fn(),
    setContextOptimizer: vi.fn(),
    requestStop: vi.fn().mockReturnValue(false),
  };
}

function orchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    interrupt: vi.fn().mockReturnValue(true),
    obfuscateUserMessageForHistory: vi.fn(async (_sid: string, message: unknown) => message),
    getPromptInfo: vi.fn().mockResolvedValue({}),
    getModelPricing: vi.fn().mockReturnValue(null),
  };
}

/** Значение секрета, собранное в рантайме. */
function fixtureValue(): string {
  return `v-${randomUUID()}`;
}

describe('POST /prompt — ссылки на секреты `&` (ADR-126 §6)', () => {
  let secrets: MemoryVaultSecretRepository;
  let audit: MemorySecurityAuditRepository;
  let authValue: string;
  let kvValue: string;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-secret-refs-'));
    secrets = new MemoryVaultSecretRepository();
    audit = new MemorySecurityAuditRepository();
    authValue = fixtureValue();
    kvValue = JSON.stringify({ API_URL: fixtureValue() });
    await secrets.create({
      name: 'gitverse-pat',
      scope: 'instance',
      kind: 'token',
      value: authValue,
      createdBy: 'local',
    });
    await secrets.create({
      name: 'corp-env',
      scope: 'instance',
      kind: 'kv',
      value: kvValue,
      kindSpec: { keys: ['API_URL'] },
      createdBy: 'local',
    });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function setup(content: string) {
    const app = new Hono();
    const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const eventBus = new EventBus();
    const orch = orchestrator();
    const routes = createSessionRoutes(
      auth(),
      {
        sessionManager,
        eventBus,
        queueManager: queue() as unknown as QueueProcessorManager,
        processMessage: orch.createProcessMessage(),
        orchestrator: orch as unknown as ChatOrchestrator,
        vaultSecrets: secrets,
        securityAudit: audit,
      },
      {
        resolveUserId: () => 'local',
        resolveAuthor: () => 'local',
        canAccess: (session: { ownerId?: string; userId?: string }, _c: Context, userId: string) =>
          (session.ownerId ?? session.userId) === userId,
      },
    );
    app.route('/api/v2/sessions', routes);
    const session = await sessionManager.createSession({
      title: 'S',
      userId: 'local',
      ownerId: 'local',
    });
    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    const fresh = (await sessionManager.getSession(session.id))!;
    return { res, fresh, sessionManager, sessionId: session.id };
  }

  it('заменяет `&имя` адресом, пишет ссылку и адрес в metadata', async () => {
    const { res, fresh } = await setup('возьми &gitverse-pat');
    expect(res.status).toBe(202);

    const token = formatVaultSecretToken({ projectId: null, name: 'gitverse-pat' });
    const saved = fresh.pendingMessages[0]!;
    expect(saved.content).toBe(`возьми ${token}`);
    // Значения секрета в истории нет — только адрес.
    expect(saved.content).not.toContain(authValue);

    const refs = fresh.obfuscationRefs ?? {};
    expect(refs[token]).toEqual({
      scope: 'instance',
      projectId: null,
      secretId: expect.any(String) as unknown as string,
    });

    const secretRefs = saved.metadata?.secretRefs as Array<Record<string, unknown>>;
    expect(secretRefs).toEqual([
      { name: 'gitverse-pat', scope: 'instance', secretId: refs[token]!.secretId },
    ]);
    // Anti-leak: значения нет ни в метаданных, ни в ссылках.
    expect(JSON.stringify(saved.metadata)).not.toContain(authValue);
    expect(JSON.stringify(refs)).not.toContain(authValue);

    // Журнал `scope:'vault'`: использование секрета атрибутировано автору.
    const journal = await audit.list({ scope: 'vault' });
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({
      action: 'use',
      actor: 'local',
      after: { purpose: 'prompt-ref', name: 'gitverse-pat', scope: 'instance' },
    });
  });

  it('сохранённый токен раскрывается на подстановке, а после `revoke` — SECRET_UNRESOLVED', async () => {
    const { fresh, sessionManager, sessionId } = await setup('возьми &gitverse-pat');
    const token = formatVaultSecretToken({ projectId: null, name: 'gitverse-pat' });
    const saved = fresh.pendingMessages[0]!;
    expect(saved.content).toContain(token);

    const store = new ObfuscationMapStore(
      sessionManager,
      createVaultSecretValueResolver(secrets),
    );
    await expect(store.restoreForText(sessionId, `curl -H "${token}"`)).resolves.toBe(
      `curl -H "${authValue}"`,
    );

    // Отзыв записи: ссылка осталась, значения больше нет — fail-closed.
    const secretId = fresh.obfuscationRefs![token]!.secretId;
    await secrets.revoke({ scope: 'instance', projectId: null }, secretId);
    const storeAfterRevoke = new ObfuscationMapStore(
      sessionManager,
      createVaultSecretValueResolver(secrets),
    );
    const error = await storeAfterRevoke
      .restoreForText(sessionId, `curl -H "${token}"`)
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnresolvedError);
    expect((error as SecretUnresolvedError).code).toBe('SECRET_UNRESOLVED');
  });

  it('ключ `kv`-секрета (`&имя:ключ`) разрешается и пишется в metadata', async () => {
    const { res, fresh } = await setup('значение &corp-env:API_URL');
    expect(res.status).toBe(202);
    const token = formatVaultSecretToken({
      projectId: null,
      name: 'corp-env',
      key: 'API_URL',
    });
    const saved = fresh.pendingMessages[0]!;
    expect(saved.content).toBe(`значение ${token}`);
    expect(fresh.obfuscationRefs?.[token]).toBeDefined();
    expect(saved.metadata?.secretRefs).toEqual([
      { name: 'corp-env', scope: 'instance', secretId: expect.any(String), key: 'API_URL' },
    ]);
  });

  it('неизвестное имя → 400 SECRET_REFERENCE_NOT_FOUND без значения', async () => {
    const { res, fresh } = await setup('возьми &nope');
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('SECRET_REFERENCE_NOT_FOUND');
    expect(body.error.message).toContain('nope');
    // Ни значения, ни его фрагментов в ответе нет; сообщение не создано.
    expect(JSON.stringify(body)).not.toContain(authValue);
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.obfuscationRefs ?? {}).toEqual({});
  });

  it('неизвестный ключ → 400 SECRET_REFERENCE_KEY_NOT_FOUND', async () => {
    const { res } = await setup('&corp-env:MISSING');
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('SECRET_REFERENCE_KEY_NOT_FOUND');
    expect(JSON.stringify(body)).not.toContain(kvValue);
  });

  it('`:ключ` у не-`kv` записи → 400 SECRET_REFERENCE_NOT_KV', async () => {
    const { res } = await setup('&gitverse-pat:KEY');
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('SECRET_REFERENCE_NOT_KV');
  });

  it('запись без значения (`pending`) → 400 SECRET_REFERENCE_NOT_INITIALIZED', async () => {
    await secrets.create({ name: 'later', scope: 'instance', kind: 'token', createdBy: 'local' });
    const { res } = await setup('&later');
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('SECRET_REFERENCE_NOT_INITIALIZED');
  });

  it('user-directed хвост не резолвится: `&` после `@user` — обычный текст', async () => {
    // Участник сессии — сам владелец (`local`), поэтому `@local` даёт границу.
    const { res, fresh } = await setup('агентная часть @local и &gitverse-pat');
    expect(res.status).toBe(202);
    const agent = fresh.pendingMessages[0]!;
    expect(agent.content).toContain('агентная часть');
    expect(agent.content).not.toContain('⟦SYNTH_SECRET');
    // Хвост сохранён отдельным сообщением и ссылку не раскрывает.
    const tail = fresh.messages.find((message) => message.metadata?.userDirected === true);
    expect(tail?.content).toContain('&gitverse-pat');
    expect(tail?.metadata?.secretRefs).toBeUndefined();
  });
});
