/**
 * PROP-145 (фаза 5a): SSH-ключи в vault — часть PostgreSQL-драйвера, проверяемая
 * **без живой БД**.
 *
 * Что здесь доказывается (поведение против живой БД — контрактный suite core,
 * `storage/contract/postgres.test.ts`, гейт `SYNTH_TEST_POSTGRES_DSN`):
 * - форма ссылки `secret_ref` — контракт между драйвером и core-хелперами vault:
 *   испорченное значение читается как «ссылки нет» (`undefined`), а не «что попало»;
 * - параметр `jsonb` для `secret_ref`: нет ссылки — `NULL` (а не `'null'::jsonb`,
 *   иначе `secret_ref ? 'secretId'` в SQL дал бы ложное совпадение);
 * - `rotateMasterKey` не пытается расшифровать строку, материал которой уже в vault:
 *   такой ключ попадает в `skipped` legacy-плана, а материал перешифровывает порт
 *   секретов (он вызывается тем же вызовом; в `dryRun` — не вызывается).
 *
 * Запросы идут через подставной `PostgresConnection`: ротация — это `SELECT` строк
 * `ssh_keys` + `UPDATE` legacy-полей, поэтому живая БД не нужна.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PostgresConnection } from '../pool.js';
import type { PortDeps } from './deps.js';
import { resolveCoreSyncDeps } from './core-sync.js';
import {
  asSshKeySecretRef,
  buildContentPorts,
  sshKeySecretRefParam,
} from './content.js';
import type { SshKeySecretRefWriter } from '@itphx/synth-core';
import type { SSHKeyRepository, VaultSecretRepository } from '@itphx/synth-core';

/** Мастер-ключи: материалам ротации нужен ровно 32 байта. */
const OLD_KEY = Buffer.alloc(32, 3);
const NEW_KEY = Buffer.alloc(32, 5);
/** Материал legacy-ключа (шифруется старым ключом в самом тесте). */
const LEGACY_PRIVATE_KEY = 'legacy-private-key-material';

/** Вызов подставного соединения (текст запроса + параметры). */
interface QueryCall {
  text: string;
  params?: unknown[];
}

/** Строка `ssh_keys` в том виде, в каком её вернул бы `SELECT *`. */
function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'key_1',
    name: 'vault-key',
    type: 'user',
    private_enc: null,
    passphrase_enc: null,
    agent_ids: [],
    usages: ['git'],
    allow_hosts: [],
    allow_ports: [],
    secret_ref: { scope: 'instance', secretId: 'sec_1' },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: null,
    ...over,
  };
}

/** Подставное соединение: отдаёт подготовленные строки `ssh_keys`, всё остальное — пусто. */
function makeConnection(rows: unknown[]): { connection: PostgresConnection; calls: QueryCall[] } {
  const calls: QueryCall[] = [];
  const query = async (text: string, params?: unknown[]): Promise<unknown[]> => {
    calls.push({ text, params });
    if (text.includes('to_regclass')) return [{ t: 'public.schema_migrations' }];
    if (text.includes('FROM schema_migrations')) return [{ version: 44 }];
    if (text.includes('FROM ssh_keys')) return rows;
    return [];
  };
  const connection = {
    schema: 'public',
    query,
    async withTransaction<T>(fn: (tx: { query: typeof query }) => Promise<T>): Promise<T> {
      return fn({ query });
    },
  } as unknown as PostgresConnection;
  return { connection, calls };
}

/** Порты `content` поверх подставного соединения (vault — заглушка). */
async function buildPorts(
  rows: unknown[],
  secrets: VaultSecretRepository,
): Promise<{
  sshKeys: SSHKeyRepository & SshKeySecretRefWriter;
  calls: QueryCall[];
  settle: () => Promise<void>;
}> {
  const { connection, calls } = makeConnection(rows);
  const dataDir = await mkdtemp(join(tmpdir(), 'synth-pg-sshkeys-'));
  const pending: Promise<unknown>[] = [];
  const deps: PortDeps = {
    connection,
    dataDir,
    coreSync: await resolveCoreSyncDeps({ dataDir }),
    trackBackground: (task) => pending.push(task),
  };
  const ports = buildContentPorts(deps, { secrets });
  return {
    sshKeys: ports.sshKeys as SSHKeyRepository & SshKeySecretRefWriter,
    calls,
    settle: async () => {
      await Promise.all(pending.map((task) => task.catch(() => undefined)));
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

/** Заглушка порта секретов: нужен только факт вызова ротации. */
function makeSecrets(): VaultSecretRepository & { rotated: Array<[string, string]> } {
  const rotated: Array<[string, string]> = [];
  return {
    rotated,
    async rotateMasterKey(oldKey: string, newKey: string) {
      rotated.push([oldKey, newKey]);
      return { rotated: 0, skipped: 0 };
    },
  } as unknown as VaultSecretRepository & { rotated: Array<[string, string]> };
}

describe('asSshKeySecretRef (PROP-145 фаза 5a)', () => {
  it('валидная ссылка нормализуется (лишние поля отбрасываются)', () => {
    expect(asSshKeySecretRef({ scope: 'instance', secretId: 'sec_1', extra: 'x' })).toEqual({
      scope: 'instance',
      secretId: 'sec_1',
    });
  });

  it('испорченное значение читается как «ссылки нет»', () => {
    expect(asSshKeySecretRef(null)).toBeUndefined();
    expect(asSshKeySecretRef(undefined)).toBeUndefined();
    expect(asSshKeySecretRef('sec_1')).toBeUndefined();
    expect(asSshKeySecretRef(['sec_1'])).toBeUndefined();
    expect(asSshKeySecretRef({})).toBeUndefined();
    // Проектный скоуп для SSH-ключей недействителен (ADR-076: ключи инстансные).
    expect(asSshKeySecretRef({ scope: 'project', secretId: 'sec_1' })).toBeUndefined();
    expect(asSshKeySecretRef({ scope: 'instance' })).toBeUndefined();
    expect(asSshKeySecretRef({ scope: 'instance', secretId: '   ' })).toBeUndefined();
  });
});

describe('sshKeySecretRefParam (PROP-145 фаза 5a)', () => {
  it('нет ссылки — NULL, есть — jsonb-параметр', () => {
    expect(sshKeySecretRefParam(undefined)).toBeNull();
    expect(JSON.parse(sshKeySecretRefParam({ scope: 'instance', secretId: 'sec_1' })!)).toEqual({
      scope: 'instance',
      secretId: 'sec_1',
    });
  });
});

describe('rotateMasterKey: материал в vault (PROP-145 фаза 5a)', () => {
  let settle: (() => Promise<void>) | null = null;

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await settle?.();
    settle = null;
  });

  it('vault-backed строка — skipped в legacy-плане, UPDATE не выполняется', async () => {
    const secrets = makeSecrets();
    const built = await buildPorts([row()], secrets);
    settle = built.settle;
    const core = await import('@itphx/synth-core');

    const result = await built.sshKeys.rotateMasterKey(OLD_KEY, NEW_KEY, { dryRun: true });

    expect(result).toEqual({ total: 1, rotated: 0, upgraded: 0, skipped: 1, ids: [] });
    expect(built.calls.some((call) => call.text.includes('UPDATE ssh_keys'))).toBe(false);
    // dryRun: порт секретов не трогаем.
    expect(secrets.rotated).toEqual([]);
    // Строка не расшифровывалась (материала в ней нет) — значит и ошибки нет.
    expect(core.SSHKeyStoreError).toBeTypeOf('function');
  }, 30_000);

  it('legacy-строка по-прежнему ротируется; vault-ротация делегируется порту секретов', async () => {
    const secrets = makeSecrets();
    const core = await import('@itphx/synth-core');
    const legacyEnc = core.encryptSecret(LEGACY_PRIVATE_KEY, OLD_KEY);
    const built = await buildPorts(
      [row({ id: 'key_legacy', name: 'legacy-key', private_enc: legacyEnc, secret_ref: null })],
      secrets,
    );
    settle = built.settle;

    const dryRun = await built.sshKeys.rotateMasterKey(OLD_KEY, NEW_KEY, { dryRun: true });
    expect(dryRun).toEqual({ total: 1, rotated: 1, upgraded: 0, skipped: 0, ids: ['key_legacy'] });
    expect(built.calls.some((call) => call.text.includes('UPDATE ssh_keys'))).toBe(false);
    expect(secrets.rotated).toEqual([]);

    const result = await built.sshKeys.rotateMasterKey(OLD_KEY, NEW_KEY);
    expect(result.ids).toEqual(['key_legacy']);
    const update = built.calls.find((call) => call.text.includes('UPDATE ssh_keys'));
    expect(update).toBeDefined();
    // Материал перешифрован новым ключом и читается им.
    const [id, privateEnc] = update!.params as [string, string];
    expect(id).toBe('key_legacy');
    expect(core.decryptSecret(privateEnc, NEW_KEY)).toBe(LEGACY_PRIVATE_KEY);
    // Vault-ротация вызвана тем же прогоном — один механизм на все хранилища.
    expect(secrets.rotated).toEqual([[OLD_KEY.toString('base64'), NEW_KEY.toString('base64')]]);
  }, 30_000);

  it('нерасшифровываемый legacy-материал — preflight_failed, записей нет', async () => {
    const secrets = makeSecrets();
    const core = await import('@itphx/synth-core');
    const built = await buildPorts(
      [
        row({
          id: 'key_bad',
          name: 'broken-key',
          private_enc: core.encryptSecret(LEGACY_PRIVATE_KEY, Buffer.alloc(32, 9)),
          secret_ref: null,
        }),
      ],
      secrets,
    );
    settle = built.settle;

    await expect(built.sshKeys.rotateMasterKey(OLD_KEY, NEW_KEY)).rejects.toMatchObject({
      code: 'preflight_failed',
    });
    expect(built.calls.some((call) => call.text.includes('UPDATE ssh_keys'))).toBe(false);
    expect(secrets.rotated).toEqual([]);
  }, 30_000);
});
