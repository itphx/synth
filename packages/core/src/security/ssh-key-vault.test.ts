/**
 * PROP-145 (фаза 5a): материал SSH-ключа в едином слое секретов (vault) —
 * файловая и in-memory реализации, legacy-совместимость и крайние случаи.
 *
 * Что здесь проверяется (контрактная часть — `storage/contract/ssh-key-vault.contract.ts`,
 * она же гоняется на PostgreSQL по DSN):
 * - на диске нет материала: в `secrets/ssh-keys/<id>.json` только `secretRef`,
 *   а сам ключ и passphrase лежат в `vault/instance.json` (`kind: 'keypair'`);
 * - legacy-запись (`enc:v1:…` в самой записи) читается прежним путём, и
 *   предупреждение «перенесите» печатается **один раз** на ключ (иначе `reveal`
 *   на каждый git-вызов залил бы лог);
 * - `assignSecretRef(..., { purgeMaterial: true })` обнуляет legacy-материал;
 * - `update` материала legacy-ключа поднимает ключ в vault и убирает legacy-поля;
 * - `secretRef` без порта секретов — fail-closed (`decrypt_failed`), а не «пустой ключ»;
 * - `delete` убирает запись vault, но не трогает её, пока на неё ссылается другая
 *   запись.
 *
 * Значения (приватный ключ/passphrase) в отчёты не попадают — проверки сравнивают
 * материал только между собой.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemorySSHKeyRepository } from '../storage/memory/content.js';
import { MemoryVaultSecretRepository } from '../storage/memory/vault-secrets.js';
import { SSHKeyStore, SSHKeyStoreError } from '../storage/ssh-key-store.js';
import { VaultSecretStore } from '../storage/vault-secret-store.js';
import { clearMasterKeyCache } from './crypto.js';
import {
  hasLegacySshKeyMaterial,
  isSshKeySecretRef,
  resetLegacySshKeyWarnings,
  sshKeySecretName,
} from './ssh-key-vault.js';

/** Мастер-ключ (base64, 32 байта) — файл `master.key` не создаётся. */
const MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
/** Тестовый материал ключа: не должен появляться ни на диске, ни в логах. */
const PRIVATE_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'ssh-key-material-do-not-leak',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');
/** Passphrase — второй секрет записи vault. */
const PASSPHRASE = 'ssh-key-passphrase-do-not-leak';

const INSTANCE = { scope: 'instance', projectId: null } as const;

/** Путь файла записи ключа (внутренняя раскладка файлового хранилища). */
function recordPath(dataDir: string, id: string): string {
  return join(dataDir, 'secrets', 'ssh-keys', `${id}.json`);
}

/** Сырой JSON записи ключа (как он лежит на диске). */
async function readRecord(dataDir: string, id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(recordPath(dataDir, id), 'utf-8')) as Record<string, unknown>;
}

describe('SSH-ключи в vault (PROP-145 фаза 5a) — файловая реализация', () => {
  let dataDir: string;
  let secrets: VaultSecretStore;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-ssh-vault-'));
    secrets = new VaultSecretStore({ dataDir, secretKey: MASTER_KEY });
    resetLegacySshKeyWarnings();
  });

  afterEach(async () => {
    clearMasterKeyCache();
    resetLegacySshKeyWarnings();
    await rm(dataDir, { recursive: true, force: true });
  });

  /** Стор **без** порта секретов — legacy-раскладка (материал в записи). */
  function legacyStore(): SSHKeyStore {
    return new SSHKeyStore({ dataDir, secretKey: MASTER_KEY });
  }

  /** Стор с портом секретов — материал живёт в vault. */
  function vaultStore(): SSHKeyStore {
    return new SSHKeyStore({ dataDir, secretKey: MASTER_KEY, secrets });
  }

  it('на диске нет материала: только secretRef, материал — в vault', async () => {
    const store = vaultStore();
    const created = await store.create({
      name: 'deploy',
      privateKey: PRIVATE_KEY,
      passphrase: PASSPHRASE,
    });

    const record = await readRecord(dataDir, created.id);
    expect(record.privateKey).toBeUndefined();
    expect(record.passphrase).toBeUndefined();
    expect(isSshKeySecretRef(record.secretRef)).toBe(true);
    // Материала нет и в тексте файла (в т.ч. в зашифрованном виде).
    const text = await readFile(recordPath(dataDir, created.id), 'utf-8');
    expect(text).not.toContain('enc:v1:');
    expect(text).not.toContain('PRIVATE KEY');

    const secret = await secrets.findByName(INSTANCE, sshKeySecretName(created.id));
    expect(secret?.kind).toBe('keypair');
    expect(secret?.id).toBe((record.secretRef as { secretId: string }).secretId);
    expect(await secrets.reveal(INSTANCE, secret!.id)).toBe(PRIVATE_KEY);
    expect(await secrets.revealRefresh(INSTANCE, secret!.id)).toBe(PASSPHRASE);
    expect(await store.reveal(created.id)).toEqual({
      privateKey: PRIVATE_KEY,
      passphrase: PASSPHRASE,
    });
  });

  it('legacy-запись (enc:v1:) читается прежним путём; warn — один раз на ключ', async () => {
    const legacy = legacyStore();
    const created = await legacy.create({ name: 'legacy', privateKey: PRIVATE_KEY });

    const record = await readRecord(dataDir, created.id);
    expect(typeof record.privateKey).toBe('string');
    expect((record.privateKey as string).startsWith('enc:v1:')).toBe(true);
    expect(record.secretRef).toBeUndefined();
    expect(hasLegacySshKeyMaterial({ privateKey: record.privateKey as string })).toBe(true);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Стор с портом секретов: у записи нет `secretRef` — читаем legacy-путём.
      const store = vaultStore();
      expect(await store.reveal(created.id)).toEqual({ privateKey: PRIVATE_KEY });
      expect(await store.reveal(created.id)).toEqual({ privateKey: PRIVATE_KEY });

      const legacyWarnings = warn.mock.calls.filter((call) =>
        String(call[0]).includes('legacy-месте'),
      );
      expect(legacyWarnings).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('assignSecretRef без purgeMaterial сохраняет резерв, с purgeMaterial — обнуляет', async () => {
    const legacy = legacyStore();
    const created = await legacy.create({
      name: 'reserve',
      privateKey: PRIVATE_KEY,
      passphrase: PASSPHRASE,
    });

    // 1. Перенос «как есть»: ссылка ставится, legacy-материал остаётся резервом.
    const ref = { scope: 'instance', secretId: 'sec_reserve' } as const;
    expect(await legacy.assignSecretRef(created.id, ref)).toBe(true);
    const kept = await readRecord(dataDir, created.id);
    expect(kept.secretRef).toEqual(ref);
    expect(typeof kept.privateKey).toBe('string');

    // 2. После сверки — материализация ссылки и удаление legacy-полей.
    expect(await legacy.assignSecretRef(created.id, ref, { purgeMaterial: true })).toBe(true);
    const purged = await readRecord(dataDir, created.id);
    expect(purged.secretRef).toEqual(ref);
    expect(purged.privateKey).toBeUndefined();
    expect(purged.passphrase).toBeUndefined();

    // Ключа нет — `false`, а не исключение (удалён параллельно).
    expect(await legacy.assignSecretRef('нет-такого', ref)).toBe(false);
  });

  it('update материала legacy-ключа поднимает его в vault и убирает legacy-поля', async () => {
    const legacy = legacyStore();
    const created = await legacy.create({ name: 'upgrade', privateKey: PRIVATE_KEY });

    const store = vaultStore();
    await store.update(created.id, { passphrase: PASSPHRASE });

    const record = await readRecord(dataDir, created.id);
    expect(record.privateKey).toBeUndefined();
    expect(record.passphrase).toBeUndefined();
    expect(isSshKeySecretRef(record.secretRef)).toBe(true);
    // Материал сохранён (прежний ключ + новая passphrase).
    expect(await store.reveal(created.id)).toEqual({
      privateKey: PRIVATE_KEY,
      passphrase: PASSPHRASE,
    });
  });

  it('secretRef без порта секретов → decrypt_failed (fail-closed, не пустой ключ)', async () => {
    const created = await vaultStore().create({ name: 'no-port', privateKey: PRIVATE_KEY });

    const withoutPort = legacyStore();
    await expect(withoutPort.reveal(created.id)).rejects.toMatchObject({
      code: 'decrypt_failed',
    });
    await expect(withoutPort.reveal(created.id)).rejects.toBeInstanceOf(SSHKeyStoreError);
  });

  it('delete убирает запись vault; общая ссылка — запись остаётся', async () => {
    const store = vaultStore();
    const first = await store.create({ name: 'shared-a', privateKey: PRIVATE_KEY });
    const second = await store.create({ name: 'shared-b', privateKey: PRIVATE_KEY });

    const firstSecret = await secrets.findByName(INSTANCE, sshKeySecretName(first.id));
    expect(firstSecret).not.toBeNull();
    // Вторая запись ссылается на тот же секрет (модель такого не создаёт, но
    // удаление обязано проверять факт, а не верить в уникальность ссылки).
    await store.assignSecretRef(second.id, { scope: 'instance', secretId: firstSecret!.id });

    expect(await store.delete(first.id)).toBe(true);
    expect(await secrets.get(INSTANCE, firstSecret!.id)).not.toBeNull();

    // Последняя ссылка удалена — запись vault уходит.
    expect(await store.delete(second.id)).toBe(true);
    expect(await secrets.get(INSTANCE, firstSecret!.id)).toBeNull();
  });

  it('ключ без материала (ни ссылки, ни legacy) → decrypt_failed', async () => {
    const legacy = legacyStore();
    const created = await legacy.create({ name: 'broken', privateKey: PRIVATE_KEY });
    const record = await readRecord(dataDir, created.id);
    delete record.privateKey;
    await writeFile(recordPath(dataDir, created.id), JSON.stringify(record), 'utf-8');

    await expect(legacy.reveal(created.id)).rejects.toMatchObject({ code: 'decrypt_failed' });
  });
});

describe('SSH-ключи в vault (PROP-145 фаза 5a) — in-memory реализация', () => {
  beforeEach(() => {
    resetLegacySshKeyWarnings();
  });

  afterEach(() => {
    resetLegacySshKeyWarnings();
  });

  it('без порта секретов материал в записи; с портом — secretRef и vault', async () => {
    const legacy = new MemorySSHKeyRepository();
    const legacyKey = await legacy.create({ name: 'mem-legacy', privateKey: PRIVATE_KEY });
    // In-memory `listRaw` секретов не отдаёт (шифровать нечего) — материал
    // достаётся только `reveal` прежним (legacy) путём.
    expect((await legacy.listRaw())[0]?.privateKey).toBeUndefined();
    expect((await legacy.listRaw())[0]?.secretRef).toBeUndefined();
    expect(await legacy.reveal(legacyKey.id)).toEqual({ privateKey: PRIVATE_KEY });

    const secrets = new MemoryVaultSecretRepository();
    const store = new MemorySSHKeyRepository(secrets);
    const created = await store.create({
      name: 'mem-vault',
      privateKey: PRIVATE_KEY,
      passphrase: PASSPHRASE,
    });

    const raw = await store.listRaw();
    expect(raw[0]?.privateKey).toBeUndefined();
    expect(raw[0]?.secretRef?.secretId).toBeTruthy();
    const secret = await secrets.findByName(INSTANCE, sshKeySecretName(created.id));
    expect(secret?.id).toBe(raw[0]?.secretRef?.secretId);
    expect(await store.reveal(created.id)).toEqual({
      privateKey: PRIVATE_KEY,
      passphrase: PASSPHRASE,
    });

    // Legacy-ключ в этом сторе не появился (свой Map): читаем только новый.
    expect(await store.reveal(legacyKey.id)).toBeNull();
  });

  it('update материала обновляет vault; delete убирает запись vault', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const store = new MemorySSHKeyRepository(secrets);
    const created = await store.create({ name: 'mem-update', privateKey: PRIVATE_KEY });
    const ref = (await store.listRaw())[0]?.secretRef;
    expect(ref).toBeDefined();

    await store.update(created.id, { privateKey: `${PRIVATE_KEY}\n# rotated` });
    expect(await secrets.reveal(INSTANCE, ref!.secretId)).toBe(`${PRIVATE_KEY}\n# rotated`);
    // Ссылка не пересоздана.
    expect((await store.listRaw())[0]?.secretRef?.secretId).toBe(ref!.secretId);

    expect(await store.delete(created.id)).toBe(true);
    expect(await secrets.get(INSTANCE, ref!.secretId)).toBeNull();
  });

  it('assignSecretRef + purgeMaterial обнуляет legacy-материал в памяти', async () => {
    const store = new MemorySSHKeyRepository();
    const created = await store.create({ name: 'mem-purge', privateKey: PRIVATE_KEY });
    expect(await store.reveal(created.id)).toEqual({ privateKey: PRIVATE_KEY });

    const ref = { scope: 'instance', secretId: 'sec_mem' } as const;
    expect(await store.assignSecretRef(created.id, ref, { purgeMaterial: true })).toBe(true);
    const raw = (await store.listRaw())[0];
    expect(raw?.secretRef).toEqual(ref);
    expect(raw?.privateKey).toBeUndefined();
    expect(raw?.passphrase).toBeUndefined();
    // Материала в записи больше нет, а порта секретов у этого стора нет —
    // fail-closed, а не «пустой ключ».
    await expect(store.reveal(created.id)).rejects.toMatchObject({ code: 'decrypt_failed' });
  });
});
