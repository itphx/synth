/**
 * Юнит-тесты схемы-маппинга `vault_secrets` (PROP-145 шаг 1b) **без живой БД**.
 *
 * Что проверяется статически:
 * - `rowToVaultSecret` не теряет поля и разворачивает `null` в `undefined` для
 *   опциональных полей (паритет с файловой реализацией: наружу идёт
 *   `VaultSecretMeta`, у которого нет ни `null`-хвостов, ни материала);
 * - `vaultSecretToRow` кладёт скоуп в ключ так же, как порт его читает:
 *   `instance` → пустой `scope_id`, `project` → `projectId`;
 * - round-trip `запись → строка → запись` не теряет ни одно поле — это гейт
 *   против «добавили колонку в миграцию и забыли маппер»;
 * - `expires_at` — строка: date-only форма (`2027-01-01`) не нормализуется
 *   (для `timestamptz` она превратилась бы в `2027-01-01T00:00:00.000Z`).
 *
 * Сам SQL-слой (создание таблицы, `UNIQUE`, `CHECK`, версия реестра) проверяет
 * `src/migrations/migrations.test.ts`; поведение порта против живой БД —
 * контрактный suite core (`storage/contract/vault-secret-repository.contract.ts`,
 * гейт `SYNTH_TEST_POSTGRES_DSN`).
 */

import { describe, expect, it } from 'vitest';
import { resolveVaultSecretState, toVaultSecretMeta } from '@itphx/synth-shared';
import type { VaultSecret } from '@itphx/synth-shared';
import {
  rowToVaultSecret,
  rowsToVaultSecrets,
  vaultScopeColumns,
  vaultSecretToRow,
  type VaultSecretRow,
} from './vault-secrets.js';

/** Полная запись секрета (все опциональные поля заданы). */
function fullSecret(over: Partial<VaultSecret> = {}): VaultSecret {
  return {
    id: 'sec_1',
    name: 'gitverse-pat',
    description: 'PAT для GitVerse: чтение репозиториев',
    scope: 'instance',
    projectId: null,
    kind: 'oauth2',
    material: 'enc:v1:AAAA',
    refreshEnc: 'enc:v1:BBBB',
    kindSpec: { provider: 'gitverse', scopes: ['repo', 'user'] },
    expiresAt: '2027-01-01',
    rotatedAt: '2026-11-25T10:00:00.000Z',
    lastUsedAt: '2026-11-25T11:00:00.000Z',
    createdBy: 'user-1',
    createdAt: '2026-11-25T09:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
    ...over,
  };
}

/** Минимальная запись (опциональных полей нет). */
function minimalSecret(over: Partial<VaultSecret> = {}): VaultSecret {
  return {
    id: 'sec_2',
    name: 'svc-key',
    scope: 'instance',
    projectId: null,
    kind: 'hash',
    material: 'hash:sha256:abc',
    createdBy: null,
    createdAt: '2026-11-25T09:00:00.000Z',
    updatedAt: '2026-11-25T09:00:00.000Z',
    ...over,
  };
}

describe('vaultScopeColumns (PROP-145: скоуп входит в ключ)', () => {
  it('instance → пустой scope_id, project → projectId', () => {
    expect(vaultScopeColumns({ scope: 'instance', projectId: null })).toEqual({
      scopeKind: 'instance',
      scopeId: '',
    });
    expect(vaultScopeColumns({ scope: 'project', projectId: 'prj_1' })).toEqual({
      scopeKind: 'project',
      scopeId: 'prj_1',
    });
  });

  it('projectId нормализуется по краям (ключ не зависит от пробелов)', () => {
    expect(vaultScopeColumns({ scope: 'project', projectId: ' prj_1 ' }).scopeId).toBe('prj_1');
  });
});

describe('rowToVaultSecret (строка → запись)', () => {
  it('разворачивает все колонки, включая jsonb-спеку и даты', () => {
    const row: VaultSecretRow = {
      scope_kind: 'project',
      scope_id: 'prj_1',
      id: 'sec_1',
      name: 'gitverse-pat',
      description: 'PAT для GitVerse: чтение репозиториев',
      kind: 'token',
      material: 'enc:v1:AAAA',
      refresh_enc: 'enc:v1:BBBB',
      kind_spec: { header: 'X-Api-Key', prefix: '' },
      expires_at: '2027-01-01',
      revoked_at: null,
      rotated_at: new Date('2026-11-25T10:00:00.000Z'),
      last_used_at: new Date('2026-11-25T11:00:00.000Z'),
      created_by: 'user-1',
      created_at: new Date('2026-11-25T09:00:00.000Z'),
      updated_at: new Date('2026-11-25T10:00:00.000Z'),
    };

    expect(rowToVaultSecret(row)).toEqual({
      id: 'sec_1',
      name: 'gitverse-pat',
      description: 'PAT для GitVerse: чтение репозиториев',
      scope: 'project',
      projectId: 'prj_1',
      kind: 'token',
      material: 'enc:v1:AAAA',
      refreshEnc: 'enc:v1:BBBB',
      kindSpec: { header: 'X-Api-Key', prefix: '' },
      expiresAt: '2027-01-01',
      rotatedAt: '2026-11-25T10:00:00.000Z',
      lastUsedAt: '2026-11-25T11:00:00.000Z',
      createdBy: 'user-1',
      createdAt: '2026-11-25T09:00:00.000Z',
      updatedAt: '2026-11-25T10:00:00.000Z',
    });
  });

  it('null-колонки становятся отсутствующими полями, а не null', () => {
    const record = rowToVaultSecret({
      scope_kind: 'instance',
      scope_id: '',
      id: 'sec_2',
      name: 'svc-key',
      description: null,
      kind: 'hash',
      material: 'hash:sha256:abc',
      refresh_enc: null,
      kind_spec: null,
      expires_at: null,
      revoked_at: null,
      rotated_at: null,
      last_used_at: null,
      created_by: null,
      created_at: '2026-11-25T09:00:00.000Z',
      updated_at: '2026-11-25T09:00:00.000Z',
    });

    expect(record.projectId).toBeNull();
    expect(record.createdBy).toBeNull();
    expect('description' in record).toBe(false);
    expect('refreshEnc' in record).toBe(false);
    expect('kindSpec' in record).toBe(false);
    expect('expiresAt' in record).toBe(false);
    expect('revokedAt' in record).toBe(false);
    expect('rotatedAt' in record).toBe(false);
    expect('lastUsedAt' in record).toBe(false);
  });

  it('instance-скоуп не подхватывает scope_id как projectId', () => {
    // Даже если в колонке оказалось значение, instance-запись проекта не имеет.
    const record = rowToVaultSecret({
      ...vaultSecretToRow(minimalSecret()),
      scope_id: 'мусор',
    });
    expect(record.scope).toBe('instance');
    expect(record.projectId).toBeNull();
  });

  it('в kindSpec попадают только известные поля (значение секрета в спеке не живёт)', () => {
    const record = rowToVaultSecret({
      ...vaultSecretToRow(minimalSecret()),
      kind_spec: { username: 'bot', value: 'утечка', header: 'Authorization' },
    });
    expect(record.kindSpec).toEqual({ username: 'bot', header: 'Authorization' });
  });

  it('kindSpec не делит ссылки с источником', () => {
    const spec = { scopes: ['repo'] };
    const record = rowToVaultSecret({ ...vaultSecretToRow(minimalSecret()), kind_spec: spec });
    record.kindSpec!.scopes!.push('admin');
    expect(spec.scopes).toEqual(['repo']);
  });

  it('срок действия — строка: date-only форма не нормализуется', () => {
    const record = rowToVaultSecret({ ...vaultSecretToRow(minimalSecret()), expires_at: '2027-01-01' });
    expect(record.expiresAt).toBe('2027-01-01');
  });

  it('описание нормализуется: края обрезаются, пустая строка — поля нет', () => {
    const base = vaultSecretToRow(minimalSecret());
    expect(
      rowToVaultSecret({ ...base, description: '  для вебхука  ' }).description,
    ).toBe('для вебхука');
    // Пустое/пробельное описание — «описания нет» (паритет с файловой и memory).
    expect('description' in rowToVaultSecret({ ...base, description: '' })).toBe(false);
    expect('description' in rowToVaultSecret({ ...base, description: '   ' })).toBe(false);
  });
});

describe('vaultSecretToRow (запись → строка)', () => {
  it('кладёт скоуп в ключ и выравнивает отсутствующие поля в null', () => {
    const row = vaultSecretToRow(minimalSecret({ scope: 'project', projectId: 'prj_9' }));
    expect(row).toEqual({
      scope_kind: 'project',
      scope_id: 'prj_9',
      id: 'sec_2',
      name: 'svc-key',
      description: null,
      kind: 'hash',
      material: 'hash:sha256:abc',
      refresh_enc: null,
      kind_spec: null,
      expires_at: null,
      revoked_at: null,
      rotated_at: null,
      last_used_at: null,
      created_by: null,
      created_at: '2026-11-25T09:00:00.000Z',
      updated_at: '2026-11-25T09:00:00.000Z',
    });
  });
});

describe('rowsToVaultSecrets (все скоупы — listRawAll, PROP-145 шаг 1c-1)', () => {
  it('маппит строки разных скоупов: instance без projectId, project — со scope_id', () => {
    const instance = fullSecret({ id: 'sec_i', name: 'gitverse-pat' });
    const project = fullSecret({
      id: 'sec_p',
      name: 'proxy-corp',
      scope: 'project',
      projectId: 'prj_1',
    });
    const hash = minimalSecret({ id: 'sec_h' });

    const secrets = rowsToVaultSecrets([instance, project, hash].map(vaultSecretToRow));

    // Порядок строк сохраняется — сортировкой занимается `listRawAll` (общий
    // хелпер core), маппинг не переставляет записи.
    expect(secrets.map((secret) => secret.id)).toEqual(['sec_i', 'sec_p', 'sec_h']);
    expect(secrets[0]).toMatchObject({ scope: 'instance', projectId: null });
    expect(secrets[1]).toMatchObject({ scope: 'project', projectId: 'prj_1' });
    // Материал сохраняется: это операция хранилища (ротация/doctor), не публичная выдача.
    expect(secrets.map((secret) => secret.material)).toEqual([
      'enc:v1:AAAA',
      'enc:v1:AAAA',
      'hash:sha256:abc',
    ]);
    expect(secrets[1]!.refreshEnc).toBe('enc:v1:BBBB');
  });

  it('пустой набор строк — пустой список (vault без записей)', () => {
    expect(rowsToVaultSecrets([])).toEqual([]);
  });
});

describe('round-trip row ⇄ запись не теряет поля', () => {
  it('полная запись (все опциональные поля) — без потерь', () => {
    for (const secret of [
      fullSecret(),
      fullSecret({ scope: 'project', projectId: 'prj_1' }),
      fullSecret({ kind: 'hash', material: 'hash:sha256:abc', refreshEnc: undefined }),
    ]) {
      expect(rowToVaultSecret(vaultSecretToRow(secret))).toEqual(secret);
    }
  });

  it('минимальная запись — без появления лишних полей', () => {
    expect(rowToVaultSecret(vaultSecretToRow(minimalSecret()))).toEqual(minimalSecret());
  });

  it('пустая kindSpec и пустой expiresAt переживают round-trip как есть', () => {
    const secret = minimalSecret({ kindSpec: {}, expiresAt: '' });
    expect(rowToVaultSecret(vaultSecretToRow(secret))).toEqual(secret);
  });

  it('описание (PROP-145 шаг 2c) переживает round-trip', () => {
    const secret = minimalSecret({ description: 'service-key для CI' });
    expect(vaultSecretToRow(secret).description).toBe('service-key для CI');
    expect(rowToVaultSecret(vaultSecretToRow(secret))).toEqual(secret);
  });

  // ADR-151 (обновление 2026-11-26): новые виды `text`/`kv` не требуют миграции
  // (колонка `kind` — text без CHECK), а `kindSpec.keys` живёт в `jsonb`.
  it("виды text/kv и kindSpec.keys переживают round-trip", () => {
    const text = minimalSecret({ kind: 'text', kindSpec: {} });
    expect(rowToVaultSecret(vaultSecretToRow(text))).toEqual(text);

    const kv = fullSecret({
      kind: 'kv',
      kindSpec: { keys: ['API_URL', 'PRIVATE_NOTE'] },
    });
    const row = vaultSecretToRow(kv);
    expect(row.kind).toBe('kv');
    expect(rowToVaultSecret(row)).toEqual(kv);
    // Наружу — имена ключей, значений в спеке нет по конструкции.
    const meta = toVaultSecretMeta(rowToVaultSecret(row));
    expect(meta.kindSpec?.keys).toEqual(['API_URL', 'PRIVATE_NOTE']);
  });
});

describe('состояние записи (ADR-151): material NULL — pending, revoked_at — revoked', () => {
  it('material IS NULL → поля нет, запись считается `pending`', () => {
    const record = rowToVaultSecret({
      ...vaultSecretToRow(minimalSecret()),
      material: null,
    });
    expect('material' in record).toBe(false);
    // Состояние — общий хелпер shared (тот же у файловой и in-memory реализаций).
    expect(resolveVaultSecretState(record)).toBe('pending');
    expect(toVaultSecretMeta(record).state).toBe('pending');
    expect(toVaultSecretMeta(record).initialized).toBe(false);
    // Маски у `pending` нет — скрывать нечего.
    expect(toVaultSecretMeta(record).mask).toBe('');
  });

  it('revoked_at заполнен → `revoked`, момент отзыва в метаданных', () => {
    const record = rowToVaultSecret({
      ...vaultSecretToRow(minimalSecret()),
      revoked_at: new Date('2026-12-01T10:00:00.000Z'),
    });
    expect(record.revokedAt).toBe('2026-12-01T10:00:00.000Z');
    const meta = toVaultSecretMeta(record);
    expect(meta.state).toBe('revoked');
    expect(meta.revokedAt).toBe('2026-12-01T10:00:00.000Z');
    // Материал при отзыве не теряется: `restore` вернёт запись в строй.
    expect(record.material).toBe('hash:sha256:abc');
  });

  it('revoked_at важнее срока и отсутствия материала (приоритет состояния)', () => {
    const record = rowToVaultSecret({
      ...vaultSecretToRow(minimalSecret({ expiresAt: '2000-01-01' })),
      material: null,
      revoked_at: '2026-12-01T10:00:00.000Z',
    });
    expect(resolveVaultSecretState(record)).toBe('revoked');
  });

  it('pending-запись переживает round-trip (материала нет — поля нет)', () => {
    const pending = minimalSecret();
    delete pending.material;
    const row = vaultSecretToRow(pending);
    expect(row.material).toBeNull();
    expect(rowToVaultSecret(row)).toEqual(pending);
  });

  it('revokedAt переживает round-trip', () => {
    const secret = minimalSecret({ revokedAt: '2026-12-01T10:00:00.000Z' });
    expect(vaultSecretToRow(secret).revoked_at).toBe('2026-12-01T10:00:00.000Z');
    expect(rowToVaultSecret(vaultSecretToRow(secret))).toEqual(secret);
  });
});
