/**
 * ADR-153 §2–§3 / ADR-126 §6: резолвер ссылок `&имя` / `&имя:ключ` на приёме
 * промпта.
 *
 * Проверяем: выбор записи (проект → инстанс), коды отказа (состояние/права/ключ),
 * замену текста адресом, запись ссылки в `obfuscationRefs` (ровно один раз и
 * идемпотентно) и главный инвариант — **значение секрета не читается**.
 *
 * Фикстуры (значения секретов) генерируются в рантайме: литералов, похожих на
 * настоящие секреты, в тестах нет (гейт `scripts/secret-scan.mjs`).
 */

import { describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  formatVaultSecretToken,
  type ObfuscationSecretRef,
  type VaultSecretMeta,
} from '@itphx/synth-shared';

import {
  resolveSecretReferences,
  SecretReferenceError,
  type ResolveSecretReferencesOptions,
} from './secret-references.js';
import { parseInput } from './parser.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import { MemorySecurityAuditRepository } from '../../storage/memory/security-audit.js';
import type { SecretPrincipal } from '../../security/can-use-secret.js';

/** Значение секрета, собранное в рантайме (в репозитории литерала нет). */
function fixtureValue(): string {
  return `v-${randomUUID()}`;
}

const ADMIN: SecretPrincipal = { userId: 'admin-1', roles: ['ADMIN'] };
const PROJECT_ID = '0b1f9e2c-1111-4222-8333-944455556666';

/** Порт секретов с одной-двумя записями. */
async function makeRepo(): Promise<{
  repository: MemoryVaultSecretRepository;
  instanceMeta: VaultSecretMeta;
  kvMeta: VaultSecretMeta;
  values: Record<string, string>;
}> {
  const repository = new MemoryVaultSecretRepository();
  const tokenValue = fixtureValue();
  const kvValue = JSON.stringify({ API_URL: fixtureValue(), DB_URL: fixtureValue() });
  const instanceMeta = await repository.create({
    name: 'gitverse-pat',
    scope: 'instance',
    kind: 'token',
    value: tokenValue,
    createdBy: 'local',
  });
  const kvMeta = await repository.create({
    name: 'corp-env',
    scope: 'instance',
    kind: 'kv',
    value: kvValue,
    kindSpec: { keys: ['API_URL', 'DB_URL'] },
    createdBy: 'local',
  });
  return {
    repository,
    instanceMeta,
    kvMeta,
    values: {
      'gitverse-pat': tokenValue,
      'corp-env': kvValue,
      API_URL: 'https://api.example.invalid',
    },
  };
}

/** Минимальный набор опций: текст + принципал ADMIN + порт. */
function baseOptions(
  text: string,
  repository: MemoryVaultSecretRepository,
  overrides: Partial<ResolveSecretReferencesOptions> = {},
): ResolveSecretReferencesOptions {
  return {
    text,
    secrets: parseInput(text).secrets,
    principal: ADMIN,
    repository,
    ...overrides,
  };
}

describe('resolveSecretReferences — выбор записи (ADR-153 §2)', () => {
  it('проектная запись предпочтительнее инстансной при одинаковом имени', async () => {
    const { repository } = await makeRepo();
    const projectMeta = await repository.create({
      name: 'gitverse-pat',
      scope: 'project',
      projectId: PROJECT_ID,
      kind: 'token',
      value: fixtureValue(),
      createdBy: 'local',
    });

    const result = await resolveSecretReferences(
      baseOptions('возьми &gitverse-pat', repository, { projectId: PROJECT_ID }),
    );

    expect(result.resolved).toHaveLength(1);
    expect(result.resolved[0]).toMatchObject({
      name: 'gitverse-pat',
      scope: 'project',
      projectId: PROJECT_ID,
      secretId: projectMeta.id,
      key: null,
    });
    expect(result.text).toBe(
      `возьми ${formatVaultSecretToken({ projectId: PROJECT_ID, name: 'gitverse-pat' })}`,
    );
    expect(Object.keys(result.refs)).toEqual([
      formatVaultSecretToken({ projectId: PROJECT_ID, name: 'gitverse-pat' }),
    ]);
    expect(Object.values(result.refs)[0]).toEqual({
      scope: 'project',
      projectId: PROJECT_ID,
      secretId: projectMeta.id,
    });
  });

  it('инстансная запись используется, если проектной с таким именем нет', async () => {
    const { repository, instanceMeta } = await makeRepo();
    const result = await resolveSecretReferences(
      baseOptions('&gitverse-pat', repository, { projectId: PROJECT_ID }),
    );
    expect(result.resolved[0]).toMatchObject({
      scope: 'instance',
      projectId: null,
      secretId: instanceMeta.id,
    });
    expect(result.text).toBe(
      formatVaultSecretToken({ projectId: null, name: 'gitverse-pat' }),
    );
  });

  it('сессия без проекта видит только инстансный скоуп', async () => {
    const { repository } = await makeRepo();
    await repository.create({
      name: 'project-only',
      scope: 'project',
      projectId: PROJECT_ID,
      kind: 'token',
      value: fixtureValue(),
      createdBy: 'local',
    });
    await expect(
      resolveSecretReferences(baseOptions('&project-only', repository, { projectId: null })),
    ).rejects.toMatchObject({ code: 'SECRET_REFERENCE_NOT_FOUND' });
  });
});

describe('resolveSecretReferences — коды отказа', () => {
  it('нет записи ни в проекте, ни в инстансе → NOT_FOUND', async () => {
    const { repository } = await makeRepo();
    const error = await resolveSecretReferences(
      baseOptions('&nope', repository),
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretReferenceError);
    expect((error as SecretReferenceError).code).toBe('SECRET_REFERENCE_NOT_FOUND');
    expect((error as SecretReferenceError).secretName).toBe('nope');
  });

  it('`pending` (значение не задано) → NOT_INITIALIZED', async () => {
    const { repository } = await makeRepo();
    await repository.create({ name: 'later', scope: 'instance', kind: 'token', createdBy: 'local' });
    await expect(resolveSecretReferences(baseOptions('&later', repository))).rejects.toMatchObject({
      code: 'SECRET_REFERENCE_NOT_INITIALIZED',
    });
  });

  it('отозванная запись → REVOKED', async () => {
    const { repository, instanceMeta } = await makeRepo();
    await repository.revoke({ scope: 'instance', projectId: null }, instanceMeta.id);
    await expect(
      resolveSecretReferences(baseOptions('&gitverse-pat', repository)),
    ).rejects.toMatchObject({ code: 'SECRET_REFERENCE_REVOKED' });
  });

  it('истёкший срок → EXPIRED', async () => {
    const { repository } = await makeRepo();
    await repository.create({
      name: 'stale',
      scope: 'instance',
      kind: 'token',
      value: fixtureValue(),
      expiresAt: '2000-01-01T00:00:00.000Z',
      createdBy: 'local',
    });
    await expect(resolveSecretReferences(baseOptions('&stale', repository))).rejects.toMatchObject({
      code: 'SECRET_REFERENCE_EXPIRED',
    });
  });

  it('нет права на инстансный секрет → FORBIDDEN (причина в reason)', async () => {
    const { repository } = await makeRepo();
    const error = await resolveSecretReferences(
      baseOptions('&gitverse-pat', repository, { principal: { userId: 'user-1', roles: [] } }),
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretReferenceError);
    expect((error as SecretReferenceError).code).toBe('SECRET_REFERENCE_FORBIDDEN');
    expect((error as SecretReferenceError).reason).toBe('no_grant');
  });

  it('нет права изменения проекта → FORBIDDEN', async () => {
    const { repository } = await makeRepo();
    await repository.create({
      name: 'proj-token',
      scope: 'project',
      projectId: PROJECT_ID,
      kind: 'token',
      value: fixtureValue(),
      createdBy: 'local',
    });
    await expect(
      resolveSecretReferences(
        baseOptions('&proj-token', repository, {
          projectId: PROJECT_ID,
          // Не ADMIN: проектное право проверяется швом и его нет.
          principal: { userId: 'user-1', roles: ['USER'] },
          canEditProject: async () => false,
        }),
      ),
    ).rejects.toMatchObject({ code: 'SECRET_REFERENCE_FORBIDDEN' });
  });
});

describe('resolveSecretReferences — ключи `kv` (ADR-153 §1)', () => {
  it('существующий ключ разрешается адресом с ключом', async () => {
    const { repository, kvMeta } = await makeRepo();
    const result = await resolveSecretReferences(baseOptions('&corp-env:API_URL', repository));
    expect(result.text).toBe(
      formatVaultSecretToken({ projectId: null, name: 'corp-env', key: 'API_URL' }),
    );
    expect(result.resolved[0]).toMatchObject({
      name: 'corp-env',
      scope: 'instance',
      secretId: kvMeta.id,
      key: 'API_URL',
    });
  });

  it('неизвестный ключ → KEY_NOT_FOUND', async () => {
    const { repository } = await makeRepo();
    await expect(
      resolveSecretReferences(baseOptions('&corp-env:MISSING', repository)),
    ).rejects.toMatchObject({ code: 'SECRET_REFERENCE_KEY_NOT_FOUND' });
  });

  it('`:ключ` у не-`kv` записи → NOT_KV', async () => {
    const { repository } = await makeRepo();
    await expect(
      resolveSecretReferences(baseOptions('&gitverse-pat:KEY', repository)),
    ).rejects.toMatchObject({ code: 'SECRET_REFERENCE_NOT_KV' });
  });
});

describe('resolveSecretReferences — текст, ссылки и аудит', () => {
  it('заменяет несколько ссылок и не трогает остальной текст', async () => {
    const { repository } = await makeRepo();
    const result = await resolveSecretReferences(
      baseOptions('сначала &gitverse-pat, потом &corp-env:DB_URL!', repository),
    );
    const first = formatVaultSecretToken({ projectId: null, name: 'gitverse-pat' });
    const second = formatVaultSecretToken({ projectId: null, name: 'corp-env', key: 'DB_URL' });
    expect(result.text).toBe(`сначала ${first}, потом ${second}!`);
    expect(result.resolved).toHaveLength(2);
    expect(Object.keys(result.refs)).toEqual([first, second]);
  });

  it('повторная ссылка в том же сообщении даёт одну запись и один адрес', async () => {
    const { repository } = await makeRepo();
    const result = await resolveSecretReferences(
      baseOptions('&gitverse-pat и снова &gitverse-pat', repository),
    );
    const token = formatVaultSecretToken({ projectId: null, name: 'gitverse-pat' });
    expect(result.text).toBe(`${token} и снова ${token}`);
    expect(Object.keys(result.refs)).toEqual([token]);
    expect(result.resolved).toHaveLength(1);
  });

  it('ссылка пишется в obfuscationRefs ровно один раз; повторный вызов идемпотентен', async () => {
    const { repository, instanceMeta } = await makeRepo();
    const sessionRefs: Record<string, ObfuscationSecretRef> = {};
    const writeRefs = vi.fn(async (refs: Record<string, ObfuscationSecretRef>) => {
      // Слияние — как у точечной мутации метаданных в роуте.
      Object.assign(sessionRefs, refs);
    });
    const options = baseOptions('&gitverse-pat', repository, { writeRefs });

    const first = await resolveSecretReferences(options);
    expect(writeRefs).toHaveBeenCalledTimes(1);
    const token = formatVaultSecretToken({ projectId: null, name: 'gitverse-pat' });
    expect(sessionRefs).toEqual({
      [token]: { scope: 'instance', projectId: null, secretId: instanceMeta.id },
    });

    const second = await resolveSecretReferences(options);
    // Идемпотентно: тот же ключ и то же значение — слияние не создаёт дублей.
    expect(second.refs).toEqual(first.refs);
    expect(sessionRefs).toEqual({
      [token]: { scope: 'instance', projectId: null, secretId: instanceMeta.id },
    });
    expect(Object.keys(sessionRefs)).toHaveLength(1);
  });

  it('значение секрета нигде не читается (`reveal` не вызван)', async () => {
    const { repository, values } = await makeRepo();
    const reveal = vi.spyOn(repository, 'reveal');
    const revealRefresh = vi.spyOn(repository, 'revealRefresh');
    const result = await resolveSecretReferences(
      baseOptions('&gitverse-pat и &corp-env:API_URL', repository),
    );
    expect(result.resolved).toHaveLength(2);
    expect(reveal).not.toHaveBeenCalled();
    expect(revealRefresh).not.toHaveBeenCalled();
    // И в самом результате значения нет — только адрес.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(values['gitverse-pat']!);
    expect(serialized).not.toContain(values['corp-env']!);
  });

  it('разрешённая ссылка попадает в журнал `scope:vault` как `action:use` / `purpose:prompt-ref`', async () => {
    const { repository, instanceMeta, values } = await makeRepo();
    const audit = new MemorySecurityAuditRepository();
    await resolveSecretReferences(
      baseOptions('&gitverse-pat', repository, {
        audit: { repository: audit, actor: 'alice' },
      }),
    );
    const entries = await audit.list({ scope: 'vault' });
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.action).toBe('use');
    expect(entry.actor).toBe('alice');
    expect(entry.before).toBeNull();
    expect(entry.after).toMatchObject({
      op: 'use',
      purpose: 'prompt-ref',
      secretId: instanceMeta.id,
      name: 'gitverse-pat',
      scope: 'instance',
    });
    // Anti-leak: значения секрета в записи журнала нет.
    expect(JSON.stringify(entry)).not.toContain(values['gitverse-pat']!);
  });
});
