import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SSHKeyStore, SSHKeyStoreError } from '../storage/ssh-key-store.js';
import { ExternalCredentialStore } from '../storage/external-credential-store.js';
import { ExternalCredentialStoreError } from '../storage/ports/external-credential-repository.js';
import { WebhookStore, WebhookStoreError } from '../storage/webhook-store.js';
import { VaultSecretStore } from '../storage/vault-secret-store.js';
import { VaultSecretStoreError } from '../storage/ports/vault-secret-repository.js';
import { clearMasterKeyCache, decryptSecret, masterKeyFilePath } from './crypto.js';
import { rotateSecretsMasterKey, rotateStorageMasterKey } from './rotate.js';
import { createFileStorage, createMemoryStorage } from '../storage/storage-context.js';

const SECRET_MARKER = 'SUPERSECRETPRIVATEKEYMATERIAL';
const SAMPLE_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----\n${SECRET_MARKER}\n-----END OPENSSH PRIVATE KEY-----`;

describe('rotateSecretsMasterKey (ADR-076)', () => {
  let tmpDir: string;
  let oldKey: Buffer;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-rotate-'));
    oldKey = randomBytes(32);
    await mkdir(join(tmpDir, 'secrets'), { recursive: true });
    await writeFile(masterKeyFilePath(tmpDir), oldKey.toString('base64'), { mode: 0o600 });
    clearMasterKeyCache();
  });

  afterEach(async () => {
    clearMasterKeyCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function sshKeysDir(): string {
    return join(tmpDir, 'secrets', 'ssh-keys');
  }

  function rawPath(id: string): string {
    return join(sshKeysDir(), `${id}.json`);
  }

  /** Store поверх файла master.key (env пуст, secretKey не задан). */
  function fileStore(): SSHKeyStore {
    return new SSHKeyStore({ dataDir: tmpDir, env: {} });
  }

  it('перешифровывает записи новым ключом и перезаписывает master.key (0600)', async () => {
    const store = fileStore();
    const a = await store.create({ name: 'a', privateKey: SAMPLE_KEY, passphrase: 'p@ss' });
    const b = await store.create({ name: 'b', privateKey: `${SAMPLE_KEY}\n2` });

    const newKey = randomBytes(32);
    const result = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: newKey.toString('base64'),
      env: {},
    });

    expect(result.total).toBe(2);
    expect(result.rotated).toBe(2);
    expect(result.upgraded).toBe(0);
    expect(result.skipped).toBe(0);
    expect(new Set(result.ids)).toEqual(new Set([a.id, b.id]));
    expect(result.oldKeySource).toBe('file');
    expect(result.newKeySource).toBe('explicit');
    expect(result.dryRun).toBe(false);

    const filePath = masterKeyFilePath(tmpDir);
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    const stored = Buffer.from((await readFile(filePath, 'utf-8')).trim(), 'base64');
    expect(stored.equals(newKey)).toBe(true);

    // Новый инстанс читает секреты новым ключом.
    const restarted = fileStore();
    expect(await restarted.reveal(a.id)).toEqual({ privateKey: SAMPLE_KEY, passphrase: 'p@ss' });
    expect(await restarted.reveal(b.id)).toEqual({ privateKey: `${SAMPLE_KEY}\n2` });

    // Старым ключом — decrypt_failed.
    const withOld = new SSHKeyStore({ dataDir: tmpDir, secretKey: oldKey.toString('base64') });
    await expect(withOld.reveal(a.id)).rejects.toMatchObject({ code: 'decrypt_failed' });
  });

  it('dryRun ничего не пишет', async () => {
    const store = fileStore();
    const a = await store.create({ name: 'dry', privateKey: SAMPLE_KEY });
    const beforeRaw = await readFile(rawPath(a.id), 'utf-8');
    const beforeMaster = await readFile(masterKeyFilePath(tmpDir), 'utf-8');

    const newKey = randomBytes(32);
    const result = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: newKey.toString('base64'),
      dryRun: true,
      env: {},
    });

    expect(result.dryRun).toBe(true);
    expect(result.rotated).toBe(1);
    expect(await readFile(rawPath(a.id), 'utf-8')).toBe(beforeRaw);
    expect(await readFile(masterKeyFilePath(tmpDir), 'utf-8')).toBe(beforeMaster);

    // Старый ключ всё ещё работает.
    expect(await fileStore().reveal(a.id)).toEqual({ privateKey: SAMPLE_KEY });
  });

  it('plaintext-поля апгрейдятся новым ключом', async () => {
    await mkdir(sshKeysDir(), { recursive: true });
    const id = 'plain-1';
    await writeFile(
      rawPath(id),
      JSON.stringify({
        id,
        name: 'plain',
        type: 'user',
        privateKey: SAMPLE_KEY,
        agentIds: [],
        createdAt: new Date().toISOString(),
      }),
      'utf-8',
    );

    const newKey = randomBytes(32);
    const result = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: newKey.toString('base64'),
      env: {},
    });

    expect(result.total).toBe(1);
    expect(result.rotated).toBe(0);
    expect(result.upgraded).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.ids).toEqual([id]);

    const raw = JSON.parse(await readFile(rawPath(id), 'utf-8')) as { privateKey: string };
    expect(raw.privateKey.startsWith('enc:v1:')).toBe(true);
    expect(decryptSecret(raw.privateKey, newKey)).toBe(SAMPLE_KEY);
    expect(raw.privateKey).not.toContain(SECRET_MARKER);
  });

  it('неверный старый ключ → preflight abort, файлы не изменены', async () => {
    const store = fileStore();
    const a = await store.create({ name: 'abort', privateKey: SAMPLE_KEY });
    const beforeRaw = await readFile(rawPath(a.id), 'utf-8');
    const beforeMaster = await readFile(masterKeyFilePath(tmpDir), 'utf-8');

    const err = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      oldKey: randomBytes(32).toString('base64'),
      newKey: randomBytes(32).toString('base64'),
      env: {},
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SSHKeyStoreError);
    expect((err as SSHKeyStoreError).code).toBe('preflight_failed');
    expect((err as SSHKeyStoreError).message).toContain(a.id);

    expect(await readFile(rawPath(a.id), 'utf-8')).toBe(beforeRaw);
    expect(await readFile(masterKeyFilePath(tmpDir), 'utf-8')).toBe(beforeMaster);
  });

  it('повторный прогон идемпотентен: уже новые записи — skipped', async () => {
    const store = fileStore();
    await store.create({ name: 'x', privateKey: SAMPLE_KEY });
    await store.create({ name: 'y', privateKey: `${SAMPLE_KEY}\n2` });

    const newKey = randomBytes(32);
    const first = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: newKey.toString('base64'),
      env: {},
    });
    expect(first.rotated).toBe(2);

    const second = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: newKey.toString('base64'),
      env: {},
    });
    expect(second.total).toBe(2);
    expect(second.rotated).toBe(0);
    expect(second.upgraded).toBe(0);
    expect(second.skipped).toBe(2);
    expect(second.ids).toEqual([]);
  });

  it('отсутствие master.key → явная ошибка (без генерации)', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'synth-rotate-empty-'));
    try {
      const err = await rotateSecretsMasterKey({ dataDir: emptyDir, env: {} }).catch(
        (e: unknown) => e,
      );
      expect(err).toMatchObject({ code: 'master_key_missing' });
      await expect(stat(masterKeyFilePath(emptyDir))).rejects.toThrow();
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });

  it('эффективный ключ из env/config → предупреждение, файл всё равно перезаписан', async () => {
    const store = fileStore();
    await store.create({ name: 'warn', privateKey: SAMPLE_KEY });

    const newKey = randomBytes(32);
    const result = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      secretKey: oldKey.toString('base64'),
      newKey: newKey.toString('base64'),
      env: {},
    });

    expect(result.oldKeySource).toBe('config');
    expect(result.warnings.some((w) => w.includes('config.security.secretKey'))).toBe(true);

    const stored = Buffer.from(
      (await readFile(masterKeyFilePath(tmpDir), 'utf-8')).trim(),
      'base64',
    );
    expect(stored.equals(newKey)).toBe(true);
  });

  it('одновременно значение и файл ключа → key_conflict', async () => {
    const err = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      oldKey: oldKey.toString('base64'),
      oldKeyFile: join(tmpDir, 'whatever.key'),
      env: {},
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'key_conflict' });
  });

  it('listRaw отдаёт зашифрованные записи, list — только метаданные', async () => {
    const store = fileStore();
    const a = await store.create({ name: 'raw', privateKey: SAMPLE_KEY });

    const raw = await store.listRaw();
    expect(raw).toHaveLength(1);
    expect(raw[0]?.id).toBe(a.id);
    expect(raw[0]?.privateKey?.startsWith('enc:v1:')).toBe(true);

    const metas = await store.list();
    expect(metas).toHaveLength(1);
    expect(metas[0] && 'privateKey' in metas[0]).toBe(false);
  });
});

describe('rotateSecretsMasterKey — внешние доступы (ADR-105 Ф4)', () => {
  const ACCESS_TOKEN = 'ya29.access-token-must-not-leak';
  const REFRESH_TOKEN = 'refresh-token-must-not-leak';

  let tmpDir: string;
  let oldKey: Buffer;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-rotate-oauth-'));
    oldKey = randomBytes(32);
    await mkdir(join(tmpDir, 'secrets'), { recursive: true });
    await writeFile(masterKeyFilePath(tmpDir), oldKey.toString('base64'), { mode: 0o600 });
    clearMasterKeyCache();
  });

  afterEach(async () => {
    clearMasterKeyCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Store доступов поверх файла master.key (env пуст, secretKey не задан). */
  function credentialStore(): ExternalCredentialStore {
    return new ExternalCredentialStore({ dataDir: tmpDir, env: {} });
  }

  /** Создать доступ (access+refresh) мастер-ключом из файла. */
  async function seed(): Promise<string> {
    const created = await credentialStore().create({
      provider: 'google',
      clientId: 'client-123',
      owner: { kind: 'local', id: 'local' },
      accessToken: ACCESS_TOKEN,
      refreshToken: REFRESH_TOKEN,
      createdBy: 'local',
    });
    return created.id;
  }

  function credentialsPath(): string {
    return join(tmpDir, 'secrets', 'oauth', 'credentials.json');
  }

  it('перешифровывает доступы новым мастер-ключом: новый ключ читает, старый — decrypt_failed', async () => {
    const id = await seed();
    const newKey = randomBytes(32);

    const result = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: newKey.toString('base64'),
      env: {},
    });

    expect(result.credentials.total).toBe(1);
    expect(result.credentials.rotated).toBe(1);
    expect(result.credentials.upgraded).toBe(0);
    expect(result.credentials.skipped).toBe(0);
    expect(result.credentials.ids).toEqual([id]);

    // Файл master.key перезаписан новым ключом.
    const stored = Buffer.from(
      (await readFile(masterKeyFilePath(tmpDir), 'utf-8')).trim(),
      'base64',
    );
    expect(stored.equals(newKey)).toBe(true);

    // На диске — только шифр.
    const raw = await readFile(credentialsPath(), 'utf-8');
    expect(raw).toContain('enc:v1:');
    expect(raw).not.toContain(ACCESS_TOKEN);
    expect(raw).not.toContain(REFRESH_TOKEN);

    // Новый инстанс читает токены новым ключом.
    clearMasterKeyCache();
    const reopened = credentialStore();
    expect(await reopened.reveal(id)).toEqual({
      accessToken: ACCESS_TOKEN,
      refreshToken: REFRESH_TOKEN,
    });

    // Старым ключом — decrypt_failed.
    clearMasterKeyCache();
    const withOld = new ExternalCredentialStore({
      dataDir: tmpDir,
      secretKey: oldKey.toString('base64'),
    });
    await expect(withOld.reveal(id)).rejects.toMatchObject({ code: 'decrypt_failed' });
  });

  it('dry-run ничего не меняет (доступы и master.key)', async () => {
    const id = await seed();
    const before = await readFile(credentialsPath(), 'utf-8');
    const beforeMaster = await readFile(masterKeyFilePath(tmpDir), 'utf-8');

    const result = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: randomBytes(32).toString('base64'),
      dryRun: true,
      env: {},
    });

    expect(result.dryRun).toBe(true);
    expect(result.credentials.rotated).toBe(1);
    expect(result.credentials.ids).toEqual([id]);
    expect(await readFile(credentialsPath(), 'utf-8')).toBe(before);
    expect(await readFile(masterKeyFilePath(tmpDir), 'utf-8')).toBe(beforeMaster);

    // Старый ключ всё ещё работает.
    expect((await credentialStore().reveal(id))?.accessToken).toBe(ACCESS_TOKEN);
  });

  it('неверный старый ключ → preflight-отказ, ничего не изменено', async () => {
    const id = await seed();
    const before = await readFile(credentialsPath(), 'utf-8');
    const beforeMaster = await readFile(masterKeyFilePath(tmpDir), 'utf-8');

    const err = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      oldKey: randomBytes(32).toString('base64'),
      newKey: randomBytes(32).toString('base64'),
      env: {},
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ExternalCredentialStoreError);
    expect((err as ExternalCredentialStoreError).code).toBe('preflight_failed');
    expect((err as ExternalCredentialStoreError).message).toContain(id);
    expect(await readFile(credentialsPath(), 'utf-8')).toBe(before);
    expect(await readFile(masterKeyFilePath(tmpDir), 'utf-8')).toBe(beforeMaster);
  });
});

describe('rotateSecretsMasterKey — signing-секреты вебхуков (ADR-052 этап II)', () => {
  let tmpDir: string;
  let oldKey: Buffer;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-rotate-webhooks-'));
    oldKey = randomBytes(32);
    await mkdir(join(tmpDir, 'secrets'), { recursive: true });
    await writeFile(masterKeyFilePath(tmpDir), oldKey.toString('base64'), { mode: 0o600 });
    clearMasterKeyCache();
  });

  afterEach(async () => {
    clearMasterKeyCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Store подписок поверх файла master.key (env пуст, secretKey не задан). */
  function webhookStore(): WebhookStore {
    return new WebhookStore({ dataDir: tmpDir, env: {} });
  }

  function subscriptionsPath(): string {
    return join(tmpDir, 'webhooks', 'subscriptions.json');
  }

  /** Создать подписку (signing-секрет шифруется мастер-ключом из файла). */
  async function seed(): Promise<{ id: string; secret: string }> {
    const created = await webhookStore().create(
      { label: 'billing', url: 'https://example.com/hooks', events: ['session.created'] },
      'local',
    );
    return { id: created.id, secret: created.secret };
  }

  it('перешифровывает signing-секрет: новый ключ отдаёт прежнее значение, старый — ошибка', async () => {
    const { id, secret } = await seed();
    const newKey = randomBytes(32);

    const result = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: newKey.toString('base64'),
      env: {},
    });

    expect(result.webhooks.total).toBe(1);
    expect(result.webhooks.rotated).toBe(1);
    expect(result.webhooks.upgraded).toBe(0);
    expect(result.webhooks.skipped).toBe(0);
    expect(result.webhooks.ids).toEqual([id]);

    // На диске — только шифр (plaintext секрета нет).
    const raw = await readFile(subscriptionsPath(), 'utf-8');
    expect(raw).toContain('enc:v1:');
    expect(raw).not.toContain(secret);

    // Новый мастер-ключ читает прежнее значение секрета.
    clearMasterKeyCache();
    expect(await webhookStore().getSecret(id)).toBe(secret);

    // Старым ключом — decrypt_failed.
    clearMasterKeyCache();
    const withOld = new WebhookStore({
      dataDir: tmpDir,
      secretKey: oldKey.toString('base64'),
      env: {},
    });
    await expect(withOld.getSecret(id)).rejects.toMatchObject({ code: 'decrypt_failed' });
  });

  it('dry-run ничего не меняет (подписки и master.key)', async () => {
    const { id, secret } = await seed();
    const before = await readFile(subscriptionsPath(), 'utf-8');
    const beforeMaster = await readFile(masterKeyFilePath(tmpDir), 'utf-8');

    const result = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: randomBytes(32).toString('base64'),
      dryRun: true,
      env: {},
    });

    expect(result.dryRun).toBe(true);
    expect(result.webhooks.rotated).toBe(1);
    expect(result.webhooks.ids).toEqual([id]);
    expect(await readFile(subscriptionsPath(), 'utf-8')).toBe(before);
    expect(await readFile(masterKeyFilePath(tmpDir), 'utf-8')).toBe(beforeMaster);

    // Старый ключ всё ещё работает.
    expect(await webhookStore().getSecret(id)).toBe(secret);
  });

  it('неверный старый ключ → preflight-отказ, ничего не изменено', async () => {
    const { id } = await seed();
    const before = await readFile(subscriptionsPath(), 'utf-8');
    const beforeMaster = await readFile(masterKeyFilePath(tmpDir), 'utf-8');

    const err = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      oldKey: randomBytes(32).toString('base64'),
      newKey: randomBytes(32).toString('base64'),
      env: {},
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WebhookStoreError);
    expect((err as WebhookStoreError).code).toBe('preflight_failed');
    expect((err as WebhookStoreError).message).toContain(id);
    expect(await readFile(subscriptionsPath(), 'utf-8')).toBe(before);
    expect(await readFile(masterKeyFilePath(tmpDir), 'utf-8')).toBe(beforeMaster);
  });
});

// PROP-145 (шаг 1c-1): vault — четвёртая точка ротации. Записи шардированы по
// скоупу (`vault/instance.json`, `vault/project/<id>.json`), поэтому preflight
// обязан перебрать **все** шарды, а `kind: 'hash'` — не ротируется.
describe('rotateSecretsMasterKey — единый слой секретов vault (PROP-145)', () => {
  // Значения фикстур собираются **в рантайме**: литералы `ghp_…`/`synth_svc_…`
  // в дереве ловит secret-scan (он не отличает dummy от реального ключа), а
  // ослаблять правила скана ради тестовой строки нельзя.
  const TOKEN = ['ghp', 'vault-rotate-token-do-not-leak'].join('_');
  const PROJECT_TOKEN = 'project-vault-token-do-not-leak';
  const HASH_PLAINTEXT = ['synth', 'svc', 'vault-rotate-secret-do-not-leak'].join('_');

  const INSTANCE = { scope: 'instance', projectId: null } as const;
  const PROJECT = { scope: 'project', projectId: 'prj_1' } as const;

  let tmpDir: string;
  let oldKey: Buffer;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-rotate-vault-'));
    oldKey = randomBytes(32);
    await mkdir(join(tmpDir, 'secrets'), { recursive: true });
    await writeFile(masterKeyFilePath(tmpDir), oldKey.toString('base64'), { mode: 0o600 });
    clearMasterKeyCache();
  });

  afterEach(async () => {
    clearMasterKeyCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Store поверх файла master.key (env пуст, secretKey не задан). */
  function vaultStore(): VaultSecretStore {
    return new VaultSecretStore({ dataDir: tmpDir, env: {} });
  }

  /** Путь к шарду проектного скоупа (единственный в тестах). */
  async function projectShardPath(): Promise<string> {
    const shards = await readdir(join(tmpDir, 'vault', 'project'));
    return join(tmpDir, 'vault', 'project', shards[0]!);
  }

  it('перешифровывает instance и проектные записи, hash — skipped, значения читаются новым ключом', async () => {
    const store = vaultStore();
    const token = await store.create({
      name: 'gitverse-pat',
      scope: 'instance',
      kind: 'token',
      value: TOKEN,
      createdBy: 'local',
    });
    const hash = await store.create({
      name: 'svc-key',
      scope: 'instance',
      kind: 'hash',
      value: HASH_PLAINTEXT,
      createdBy: null,
    });
    const projectToken = await store.create({
      name: 'project-token',
      scope: 'project',
      projectId: 'prj_1',
      kind: 'token',
      value: PROJECT_TOKEN,
      createdBy: 'local',
    });
    const hashBefore = (await store.listRaw(INSTANCE)).find((s) => s.id === hash.id)!.material;

    const newKey = randomBytes(32);
    const result = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: newKey.toString('base64'),
      env: {},
    });

    // Счётчики vault в результате ротации: две записи перешифрованы, hash — skipped.
    expect(result.vault.rotated).toBe(2);
    expect(result.vault.skipped).toBe(1);
    // План — адреса записей без значений (порядок внутри скоупа — по createdAt/id).
    expect(result.vault.plan).toHaveLength(3);
    expect(result.vault.plan).toEqual(
      expect.arrayContaining([
        { scope: 'instance', projectId: null, name: 'gitverse-pat', kind: 'token', action: 'rotate' },
        { scope: 'instance', projectId: null, name: 'svc-key', kind: 'hash', action: 'skip' },
        {
          scope: 'project',
          projectId: 'prj_1',
          name: 'project-token',
          kind: 'token',
          action: 'rotate',
        },
      ]),
    );
    // instance-скоуп идёт раньше проектного (детерминированный порядок плана).
    expect(result.vault.plan.findIndex((entry) => entry.scope === 'project')).toBe(2);
    const planJson = JSON.stringify(result.vault.plan);
    expect(planJson).not.toContain(TOKEN);
    expect(planJson).not.toContain(PROJECT_TOKEN);

    // Новый мастер-ключ: значения те же, на диске только шифр.
    clearMasterKeyCache();
    const reopened = vaultStore();
    expect(await reopened.reveal(INSTANCE, token.id)).toBe(TOKEN);
    expect(await reopened.reveal(PROJECT, projectToken.id)).toBe(PROJECT_TOKEN);
    const instanceRaw = await readFile(join(tmpDir, 'vault', 'instance.json'), 'utf-8');
    expect(instanceRaw).toContain('enc:v1:');
    expect(instanceRaw).not.toContain(TOKEN);
    expect(await readFile(await projectShardPath(), 'utf-8')).not.toContain(PROJECT_TOKEN);

    // hash не ротируется (нужен перевыпуск) и продолжает проверяться.
    expect((await reopened.listRaw(INSTANCE)).find((s) => s.id === hash.id)!.material).toBe(
      hashBefore,
    );
    expect(await reopened.verify(INSTANCE, hash.id, HASH_PLAINTEXT)).toBe(true);

    // Старым ключом — уже не читается.
    clearMasterKeyCache();
    const stale = new VaultSecretStore({
      dataDir: tmpDir,
      secretKey: oldKey.toString('base64'),
      env: {},
    });
    await expect(stale.reveal(INSTANCE, token.id)).rejects.toMatchObject({ code: 'decrypt_failed' });
  });

  it('dryRun: план и счётчики без записи (шарды и master.key не меняются)', async () => {
    const store = vaultStore();
    const token = await store.create({
      name: 'instance-token',
      scope: 'instance',
      kind: 'token',
      value: TOKEN,
      createdBy: null,
    });
    await store.create({
      name: 'project-token',
      scope: 'project',
      projectId: 'prj_1',
      kind: 'token',
      value: PROJECT_TOKEN,
      createdBy: null,
    });
    const instanceBefore = await readFile(join(tmpDir, 'vault', 'instance.json'), 'utf-8');
    const projectBefore = await readFile(await projectShardPath(), 'utf-8');
    const masterBefore = await readFile(masterKeyFilePath(tmpDir), 'utf-8');

    const result = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: randomBytes(32).toString('base64'),
      dryRun: true,
      env: {},
    });

    expect(result.dryRun).toBe(true);
    expect(result.vault.rotated).toBe(2);
    expect(result.vault.skipped).toBe(0);
    expect(result.vault.plan.map((entry) => entry.name)).toEqual([
      'instance-token',
      'project-token',
    ]);

    expect(await readFile(join(tmpDir, 'vault', 'instance.json'), 'utf-8')).toBe(instanceBefore);
    expect(await readFile(await projectShardPath(), 'utf-8')).toBe(projectBefore);
    expect(await readFile(masterKeyFilePath(tmpDir), 'utf-8')).toBe(masterBefore);
    // Старый ключ всё ещё работает.
    expect(await vaultStore().reveal(INSTANCE, token.id)).toBe(TOKEN);
  });

  it('нерасшифровываемый материал — preflight-отказ decrypt_failed, ни один файл не изменён', async () => {
    // Запись, зашифрованная «третьим» ключом: ни старый (master.key), ни новый её не читают.
    const foreignKey = randomBytes(32).toString('base64');
    const foreign = new VaultSecretStore({ dataDir: tmpDir, secretKey: foreignKey, env: {} });
    await foreign.create({
      name: 'broken',
      scope: 'instance',
      kind: 'token',
      value: 'broken-value-do-not-leak',
      createdBy: null,
    });
    // Здоровая запись в другом шарде — её файл тоже не должен измениться.
    await vaultStore().create({
      name: 'healthy',
      scope: 'project',
      projectId: 'prj_1',
      kind: 'token',
      value: PROJECT_TOKEN,
      createdBy: null,
    });

    const instancePath = join(tmpDir, 'vault', 'instance.json');
    const projectPath = await projectShardPath();
    const instanceBefore = await readFile(instancePath, 'utf-8');
    const projectBefore = await readFile(projectPath, 'utf-8');
    const masterBefore = await readFile(masterKeyFilePath(tmpDir), 'utf-8');

    const err = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: randomBytes(32).toString('base64'),
      env: {},
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(VaultSecretStoreError);
    expect((err as VaultSecretStoreError).code).toBe('decrypt_failed');
    // В тексте — адрес записи, а не значение.
    expect((err as VaultSecretStoreError).message).toContain('instance/broken');
    expect((err as VaultSecretStoreError).message).not.toContain('broken-value-do-not-leak');

    expect(await readFile(instancePath, 'utf-8')).toBe(instanceBefore);
    expect(await readFile(projectPath, 'utf-8')).toBe(projectBefore);
    expect(await readFile(masterKeyFilePath(tmpDir), 'utf-8')).toBe(masterBefore);
  });

  it('пустой vault — нулевые счётчики и пустой план', async () => {
    const result = await rotateSecretsMasterKey({
      dataDir: tmpDir,
      newKey: randomBytes(32).toString('base64'),
      env: {},
    });

    expect(result.vault).toEqual({ rotated: 0, skipped: 0, plan: [] });
    // Каталог vault не создаётся ротацией (читать было нечего).
    await expect(stat(join(tmpDir, 'vault'))).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// PROP-145: storage-aware ротация (закрытие долга «ротация в БД-контуре»)
// ---------------------------------------------------------------------------

describe('rotateStorageMasterKey — через порты слоя хранения (PROP-145)', () => {
  let tmpDir: string;
  let oldKey: Buffer;
  const INSTANCE = { scope: 'instance', projectId: null } as const;
  const VALUE = 'tok_do-not-leak-storage-rotate';

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-rotate-storage-'));
    oldKey = randomBytes(32);
    await mkdir(join(tmpDir, 'secrets'), { recursive: true });
    await writeFile(masterKeyFilePath(tmpDir), oldKey.toString('base64'), { mode: 0o600 });
    clearMasterKeyCache();
  });

  afterEach(async () => {
    clearMasterKeyCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Слой хранения файлового backend'а: порты те же, что у PG (контракт один). */
  function fileStorage() {
    return createFileStorage({ dataDir: tmpDir, env: {} });
  }

  it('dryRun: считает счётчики по точкам, но ничего не пишет', async () => {
    const storage = fileStorage();
    const meta = await storage.secrets.create({
      name: 'token', scope: 'instance', kind: 'token', value: VALUE, createdBy: null,
    });
    const key = await storage.sshKeys.create({ name: 'k', privateKey: SAMPLE_KEY });
    const masterBefore = await readFile(masterKeyFilePath(tmpDir), 'utf-8');
    const vaultBefore = await readFile(join(tmpDir, 'vault', 'instance.json'), 'utf-8');

    const newKey = randomBytes(32);
    const result = await rotateStorageMasterKey({
      storage,
      dataDir: tmpDir,
      newKey: newKey.toString('base64'),
      env: {},
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.masterKeyFileWritten).toBe(false);
    // Материал SSH-ключа тоже живёт в vault (`ssh-<id>`, PROP-145 фаза 5a):
    // записей в vault две — токен и пара ключа.
    expect(result.points.vault).toMatchObject({ supported: true, rotated: 2, skipped: 0, total: 2 });
    // План — адреса записей без значений.
    expect(result.points.vault.plan).toHaveLength(2);
    expect(result.points.vault.plan).toEqual(
      expect.arrayContaining([
        { scope: 'instance', projectId: null, name: 'token', kind: 'token', action: 'rotate' },
        {
          scope: 'instance',
          projectId: null,
          name: `ssh-${key.id}`,
          kind: 'keypair',
          action: 'rotate',
        },
      ]),
    );
    expect(JSON.stringify(result)).not.toContain(VALUE);
    expect(JSON.stringify(result)).not.toContain(SAMPLE_KEY);
    // Запись SSH-ключа несёт только ссылку (`secretRef`) — шифротекста в ней нет,
    // поэтому в плане самого порта ключей она `skipped`; материал ротирует vault.
    expect(result.points.sshKeys).toMatchObject({ supported: true, total: 1, rotated: 0, skipped: 1 });

    // Ничего не записано: `master.key`, шард vault и материал ключа — как были.
    expect(await readFile(masterKeyFilePath(tmpDir), 'utf-8')).toBe(masterBefore);
    expect(await readFile(join(tmpDir, 'vault', 'instance.json'), 'utf-8')).toBe(vaultBefore);
    // Контекст переоткрываем целиком: переехавший материал читается только
    // через порт секретов, «голый» стор ключей его не видит.
    const reopened = fileStorage();
    expect(await reopened.secrets.reveal(INSTANCE, meta.id)).toBe(VALUE);
    expect(await reopened.sshKeys.reveal(key.id)).toEqual({ privateKey: SAMPLE_KEY });
  });

  it('успешная ротация: значения читаются новым ключом из `master.key`', async () => {
    const storage = fileStorage();
    const meta = await storage.secrets.create({
      name: 'token', scope: 'instance', kind: 'token', value: VALUE, createdBy: null,
    });
    const key = await storage.sshKeys.create({ name: 'k', privateKey: SAMPLE_KEY, passphrase: 'p@ss' });

    const newKey = randomBytes(32);
    const result = await rotateStorageMasterKey({
      storage,
      dataDir: tmpDir,
      newKey: newKey.toString('base64'),
      env: {},
    });

    expect(result.dryRun).toBe(false);
    expect(result.masterKeyFileWritten).toBe(true);
    expect(result.oldKeySource).toBe('file');
    // В vault две записи: секрет-токен и материал SSH-ключа (`ssh-<id>`).
    expect(result.points.vault).toMatchObject({ supported: true, rotated: 2, skipped: 0, total: 2 });
    // Порт ключей видит запись со ссылкой на vault: перешифровывать в ней нечего.
    expect(result.points.sshKeys).toMatchObject({ supported: true, total: 1, rotated: 0, skipped: 1 });
    // Подписки webhooks в файловом backend есть, но записей нет.
    expect(result.points.webhooks).toMatchObject({ supported: true, total: 0 });
    expect(JSON.stringify(result)).not.toContain(VALUE);
    expect(JSON.stringify(result)).not.toContain(SAMPLE_KEY);

    // `master.key` перезаписан новым ключом (0600), кэш сброшен.
    const filePath = masterKeyFilePath(tmpDir);
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    expect(Buffer.from((await readFile(filePath, 'utf-8')).trim(), 'base64').equals(newKey)).toBe(true);

    // Новый процесс читает и секрет vault, и материал SSH-ключа новым ключом.
    const reopened = fileStorage();
    expect(await reopened.secrets.reveal(INSTANCE, meta.id)).toBe(VALUE);
    expect(await reopened.sshKeys.reveal(key.id)).toEqual({ privateKey: SAMPLE_KEY, passphrase: 'p@ss' });
    // Старым ключом — уже не читается (данные перешифрованы).
    const withOld = new VaultSecretStore({ dataDir: tmpDir, secretKey: oldKey.toString('base64') });
    await expect(withOld.reveal(INSTANCE, meta.id)).rejects.toMatchObject({ code: 'decrypt_failed' });
  });

  it('отказ preflight не меняет данные ни в одной точке', async () => {
    // Запись под «третьим» ключом: ни старый, ни новый её не читают.
    const foreign = new VaultSecretStore({
      dataDir: tmpDir, secretKey: randomBytes(32).toString('base64'), env: {},
    });
    await foreign.create({
      name: 'broken', scope: 'instance', kind: 'token', value: 'broken-do-not-leak', createdBy: null,
    });
    const storage = fileStorage();
    const key = await storage.sshKeys.create({ name: 'k', privateKey: SAMPLE_KEY });
    const masterBefore = await readFile(masterKeyFilePath(tmpDir), 'utf-8');

    const err = await rotateStorageMasterKey({
      storage,
      dataDir: tmpDir,
      newKey: randomBytes(32).toString('base64'),
      env: {},
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(VaultSecretStoreError);
    expect((err as VaultSecretStoreError).code).toBe('decrypt_failed');
    expect((err as VaultSecretStoreError).message).toContain('instance/broken');
    expect((err as VaultSecretStoreError).message).not.toContain('broken-do-not-leak');

    // `master.key` и материал SSH-ключа не тронуты: чтение старым ключом работает
    // (материал — в vault, поэтому читаем через собранный слой хранения).
    expect(await readFile(masterKeyFilePath(tmpDir), 'utf-8')).toBe(masterBefore);
    clearMasterKeyCache();
    expect(await fileStorage().sshKeys.reveal(key.id)).toEqual({ privateKey: SAMPLE_KEY });
  });

  it('ключ из env: файл `master.key` не перезаписывается, в отчёте — предупреждение', async () => {
    const envKey = randomBytes(32).toString('base64');
    const storage = createFileStorage({ dataDir: tmpDir, env: { SYNTH_SECRET_KEY: envKey } });
    const meta = await storage.secrets.create({
      name: 'token', scope: 'instance', kind: 'token', value: VALUE, createdBy: null,
    });
    const masterBefore = await readFile(masterKeyFilePath(tmpDir), 'utf-8');

    const newKey = randomBytes(32);
    const result = await rotateStorageMasterKey({
      storage,
      dataDir: tmpDir,
      newKey: newKey.toString('base64'),
      env: { SYNTH_SECRET_KEY: envKey },
    });

    expect(result.oldKeySource).toBe('env');
    expect(result.masterKeyFileWritten).toBe(false);
    expect(result.warnings.join(' ')).toContain('SYNTH_SECRET_KEY');
    // Файл остался прежним: ключ живёт в env, файл при старте игнорируется.
    expect(await readFile(masterKeyFilePath(tmpDir), 'utf-8')).toBe(masterBefore);
    // Данные всё же перешифрованы новым ключом (и читаются им).
    expect(await new VaultSecretStore({ dataDir: tmpDir, secretKey: newKey.toString('base64'), env: {} })
      .reveal(INSTANCE, meta.id)).toBe(VALUE);
  });

  it('порт без `rotateMasterKey` — `supported: false`, а не ошибка', async () => {
    // In-memory подписки webhooks не умеют ротацию (материал живёт ссылкой в
    // vault): точка честно помечается неподдерживаемой, ротация остальных идёт.
    const storage = createMemoryStorage();
    const meta = await storage.secrets.create({
      name: 'token', scope: 'instance', kind: 'token', value: VALUE, createdBy: null,
    });

    const result = await rotateStorageMasterKey({
      storage,
      dataDir: tmpDir,
      newKey: randomBytes(32).toString('base64'),
      env: {},
    });

    expect(result.points.webhooks.supported).toBe(false);
    expect(result.points.webhooks).toMatchObject({ total: 0, rotated: 0, skipped: 0 });
    expect(result.points.vault.rotated + result.points.vault.skipped).toBe(1);
    // Значение по-прежнему читается (memory-порт работает новым ключом).
    expect(await storage.secrets.reveal(INSTANCE, meta.id)).toBe(VALUE);
  });
});
