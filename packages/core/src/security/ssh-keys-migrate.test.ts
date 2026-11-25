/**
 * PROP-145 (фаза 5a): идемпотентная миграция материала SSH-ключей в vault.
 *
 * Проверяется поведение, ради которого миграция разделена с DDL:
 * - перенос **идемпотентен**: первый прогон ставит `secretRef` и заводит запись
 *   vault, повторный — `migrated: 0` (имя записи детерминировано: `ssh-<id>`);
 * - `dryRun` ничего не пишет (ни ключ, ни vault);
 * - legacy-материал **не удаляется** без `purgeLegacy` (резерв до сверки), а с
 *   ним — обнуляется только после сверки значения из vault с legacy;
 * - ключ без материала (ни ссылки, ни `privateKey`) — `errors` с машинным кодом
 *   `no_material`, остальные ключи при этом переносятся;
 * - отчёт и лог не содержат значений (только id/имена и счётчики);
 * - стартовая миграция (`applyStartupSshKeysMigration`) — best-effort: при
 *   недоступном порте не падает и не блокирует старт инстанса.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SSHKey } from '@itphx/synth-shared';
import { SSHKeyStore } from '../storage/ssh-key-store.js';
import { VaultSecretStore } from '../storage/vault-secret-store.js';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import { VaultSecretStoreError } from '../storage/ports/vault-secret-repository.js';
import { clearMasterKeyCache } from './crypto.js';
import { sshKeySecretName } from './ssh-key-vault.js';
import {
  applyStartupSshKeysMigration,
  countLegacySshKeys,
  isSshKeySecretRefWriter,
  migrateSshKeysToVault,
} from './ssh-keys-migrate.js';

/** Мастер-ключ (base64, 32 байта). */
const MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
/** Материал ключа: не должен попадать ни в отчёт, ни в лог. */
const PRIVATE_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'ssh-key-material-do-not-leak',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');
/** Passphrase — второй секрет записи vault. */
const PASSPHRASE = 'ssh-key-passphrase-do-not-leak';

const INSTANCE = { scope: 'instance', projectId: null } as const;

describe('migrateSshKeysToVault (PROP-145 фаза 5a)', () => {
  let dataDir: string;
  /** Стор без порта секретов — legacy-раскладка материала (исходное состояние). */
  let legacy: SSHKeyStore;
  let secrets: VaultSecretStore;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-ssh-migrate-'));
    legacy = new SSHKeyStore({ dataDir, secretKey: MASTER_KEY });
    secrets = new VaultSecretStore({ dataDir, secretKey: MASTER_KEY });
  });

  afterEach(async () => {
    clearMasterKeyCache();
    await rm(dataDir, { recursive: true, force: true });
  });

  /** Стор **с** портом секретов — читает переехавшие ключи из vault. */
  function vaultBackedStore(): SSHKeyStore {
    return new SSHKeyStore({ dataDir, secretKey: MASTER_KEY, secrets });
  }

  function rawRecordPath(id: string): string {
    return join(dataDir, 'secrets', 'ssh-keys', `${id}.json`);
  }

  async function readRaw(id: string): Promise<SSHKey> {
    return JSON.parse(await readFile(rawRecordPath(id), 'utf-8')) as SSHKey;
  }

  it('переносит материал и ставит ссылку; legacy-материал остаётся резервом', async () => {
    const first = await legacy.create({ name: 'deploy', privateKey: PRIVATE_KEY });
    const second = await legacy.create({
      name: 'backup',
      privateKey: `${PRIVATE_KEY}\n# second`,
      passphrase: PASSPHRASE,
    });

    expect(countLegacySshKeys(await legacy.listRaw())).toBe(2);

    const report = await migrateSshKeysToVault({ sshKeys: legacy, secrets });
    expect(report).toEqual({
      total: 2,
      legacy: 2,
      migrated: 2,
      skipped: 0,
      purged: 0,
      errors: [],
      dryRun: false,
    });

    for (const key of [first, second]) {
      const record = await readRaw(key.id);
      expect(record.secretRef?.scope).toBe('instance');
      expect(record.secretRef?.secretId).toBeTruthy();
      // Без `purgeLegacy` материал в записи остаётся (резерв до проверки человеком).
      expect(record.privateKey).toBeTruthy();
      const secret = await secrets.findByName(INSTANCE, sshKeySecretName(key.id));
      expect(secret?.id).toBe(record.secretRef?.secretId);
      expect(secret?.kind).toBe('keypair');
    }

    // Материал читается из vault (в т.ч. passphrase — вторым секретом записи).
    expect(await vaultBackedStore().reveal(second.id)).toEqual({
      privateKey: `${PRIVATE_KEY}\n# second`,
      passphrase: PASSPHRASE,
    });
    expect(await secrets.revealRefresh(INSTANCE, (await readRaw(second.id)).secretRef!.secretId))
      .toBe(PASSPHRASE);
  });

  it('повторный прогон идемпотентен: migrated 0, все ключи skipped', async () => {
    const first = await legacy.create({ name: 'deploy', privateKey: PRIVATE_KEY });
    await migrateSshKeysToVault({ sshKeys: legacy, secrets });

    const again = await migrateSshKeysToVault({ sshKeys: legacy, secrets });
    expect(again).toMatchObject({ total: 1, legacy: 0, migrated: 0, skipped: 1, purged: 0 });
    // Ссылка не переписана и запись vault не задвоена.
    const record = await readRaw(first.id);
    expect(record.secretRef?.secretId).toBeTruthy();
    expect(await secrets.list(INSTANCE)).toHaveLength(1);
  });

  it('dryRun ничего не пишет: ни ссылки, ни записи vault', async () => {
    const created = await legacy.create({ name: 'deploy', privateKey: PRIVATE_KEY });

    const report = await migrateSshKeysToVault({ sshKeys: legacy, secrets, dryRun: true });
    expect(report).toMatchObject({ total: 1, legacy: 1, migrated: 1, skipped: 0, dryRun: true });

    const record = await readRaw(created.id);
    expect(record.secretRef).toBeUndefined();
    expect(record.privateKey).toBeTruthy();
    expect(await secrets.list(INSTANCE)).toEqual([]);
  });

  it('purgeLegacy удаляет legacy-материал после сверки с vault', async () => {
    const created = await legacy.create({
      name: 'deploy',
      privateKey: PRIVATE_KEY,
      passphrase: PASSPHRASE,
    });

    const report = await migrateSshKeysToVault({
      sshKeys: legacy,
      secrets,
      purgeLegacy: true,
    });
    expect(report).toMatchObject({ migrated: 1, purged: 1 });

    const record = await readRaw(created.id);
    expect(record.secretRef?.secretId).toBeTruthy();
    expect(record.privateKey).toBeUndefined();
    expect(record.passphrase).toBeUndefined();
    // Материал по-прежнему доступен — теперь только из vault.
    expect(await vaultBackedStore().reveal(created.id)).toEqual({
      privateKey: PRIVATE_KEY,
      passphrase: PASSPHRASE,
    });
  });

  it('ключ без материала (ни ссылки, ни privateKey) → errors no_material, остальные переносятся', async () => {
    const ok = await legacy.create({ name: 'ok', privateKey: PRIVATE_KEY });
    const broken = await legacy.create({ name: 'broken', privateKey: PRIVATE_KEY });
    const record = await readRaw(broken.id);
    delete (record as { privateKey?: string }).privateKey;
    await writeFile(rawRecordPath(broken.id), JSON.stringify(record), 'utf-8');

    const report = await migrateSshKeysToVault({ sshKeys: legacy, secrets });
    expect(report.migrated).toBe(1);
    expect(report.errors).toEqual([
      { keyId: broken.id, keyName: 'broken', code: 'no_material' },
    ]);
    // Отчёт не содержит значений.
    expect(JSON.stringify(report)).not.toContain('ssh-key-material-do-not-leak');
    expect((await readRaw(ok.id)).secretRef?.secretId).toBeTruthy();
  });

  it('лог миграции — без значений и passphrase', async () => {
    const created = await legacy.create({
      name: 'deploy',
      privateKey: PRIVATE_KEY,
      passphrase: PASSPHRASE,
    });
    const lines: string[] = [];

    await migrateSshKeysToVault({
      sshKeys: legacy,
      secrets,
      log: (message) => lines.push(message),
    });

    const log = lines.join('\n');
    expect(log).toContain('deploy');
    expect(log).not.toContain('ssh-key-material-do-not-leak');
    expect(log).not.toContain(PASSPHRASE);
    expect(JSON.stringify(await secrets.list(INSTANCE))).not.toContain('do-not-leak');
    expect(created.id).toBeTruthy();
  });

  it('isSshKeySecretRefWriter: порт без assignSecretRef распознаётся как legacy', () => {
    const legacyPort = {
      list: legacy.list.bind(legacy),
      listForAgent: legacy.listForAgent.bind(legacy),
      get: legacy.get.bind(legacy),
      create: legacy.create.bind(legacy),
      update: legacy.update.bind(legacy),
      delete: legacy.delete.bind(legacy),
      linkAgent: legacy.linkAgent.bind(legacy),
      unlinkAgent: legacy.unlinkAgent.bind(legacy),
      reveal: legacy.reveal.bind(legacy),
      listRaw: legacy.listRaw.bind(legacy),
      rotateMasterKey: legacy.rotateMasterKey.bind(legacy),
    };
    expect(isSshKeySecretRefWriter(legacyPort)).toBe(false);
    expect(isSshKeySecretRefWriter(legacy)).toBe(true);
  });
});

describe('applyStartupSshKeysMigration (PROP-145 фаза 5a, best-effort)', () => {
  let dataDir: string;
  let legacy: SSHKeyStore;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-ssh-startup-'));
    legacy = new SSHKeyStore({ dataDir, secretKey: MASTER_KEY });
  });

  afterEach(async () => {
    clearMasterKeyCache();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('нет портов → шаг не выполняется (null), старт не блокируется', async () => {
    expect(await applyStartupSshKeysMigration({})).toBeNull();
    expect(await applyStartupSshKeysMigration({ sshKeys: legacy })).toBeNull();
  });

  it('порт без assignSecretRef → null (доменный контракт не расширяется)', async () => {
    const secrets = new VaultSecretStore({ dataDir, secretKey: MASTER_KEY });
    // Порт с доменным контрактом, но без внутренней операции записи ссылки.
    const legacyPort = {
      listRaw: legacy.listRaw.bind(legacy),
      reveal: legacy.reveal.bind(legacy),
    } as unknown as SSHKeyStore;
    expect(isSshKeySecretRefWriter(legacyPort)).toBe(false);
    expect(await applyStartupSshKeysMigration({ sshKeys: legacyPort, secrets })).toBeNull();
  });

  it('недоступный порт секретов → null и предупреждение без значений', async () => {
    await legacy.create({ name: 'deploy', privateKey: PRIVATE_KEY, passphrase: PASSPHRASE });
    const brokenSecrets = {
      ...new VaultSecretStore({ dataDir, secretKey: MASTER_KEY }),
      create: async (): Promise<never> => {
        throw new VaultSecretStoreError('encryption_unavailable', 'мастер-ключ недоступен');
      },
    } as unknown as VaultSecretRepository;
    const lines: string[] = [];

    const report = await applyStartupSshKeysMigration({
      sshKeys: legacy,
      secrets: brokenSecrets,
      log: (message) => lines.push(message),
    });

    // Отчёт собран (ошибка одного ключа — не исключение), значений в логе нет.
    expect(report?.errors.map((error) => error.code)).toEqual(['encryption_unavailable']);
    const log = lines.join('\n');
    expect(log).toContain('SSH-ключи');
    expect(log).not.toContain('ssh-key-material-do-not-leak');
    expect(log).not.toContain(PASSPHRASE);
  });

  it('успешный перенос при старте: отчёт со счётчиками, лог без значений', async () => {
    await legacy.create({ name: 'deploy', privateKey: PRIVATE_KEY });
    const secrets = new VaultSecretStore({ dataDir, secretKey: MASTER_KEY });
    const lines: string[] = [];

    const report = await applyStartupSshKeysMigration({
      sshKeys: legacy,
      secrets,
      log: (message) => lines.push(message),
    });

    expect(report).toMatchObject({ total: 1, migrated: 1, errors: [] });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('перенесено в vault 1');
    expect(lines[0]).not.toContain('ssh-key-material-do-not-leak');
  });
});
