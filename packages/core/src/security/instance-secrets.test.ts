/**
 * PROP-145 (фаза 5c): инстансные секреты — пользовательские описания без
 * внутренней разметки и их идемпотентная нормализация.
 *
 * Владелец: «Убери упоминания ADR из интерфейса». `description` записи vault
 * виден человеку в разделе «Секреты», поэтому номер решения в нём недопустим
 * (в комментариях кода — допустим). Для уже созданных записей описание правится
 * **только** у системных (`createdBy: 'system:*'`) и только если в нём есть
 * `ADR-…`; пользовательские описания не переписываются.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryVaultSecretRepository } from '../storage/memory/vault-secrets.js';
import type { VaultSecretMeta, VaultSecretScopeRef } from '@itphx/synth-shared';
import type {
  UpdateVaultSecretInput,
  VaultSecretRepository,
} from '../storage/ports/vault-secret-repository.js';
import { metricsTokenDescriptor } from '../metrics/token.js';
import { proxyPasswordDescriptor } from './proxy-password.js';
import {
  bootstrapInstanceSecret,
  normalizeInstanceSecretDescription,
  type InstanceSecretDescriptor,
} from './instance-secrets.js';

const INSTANCE_REF: VaultSecretScopeRef = { scope: 'instance', projectId: null };
const SECRET_VALUE = 'metrics-token-value-do-not-leak';
const DATA_DIR = '/tmp/synth-instance-secrets-test';

/** Порт счётчика `update`: доказательство идемпотентности (второй проход — без записи). */
class CountingSecrets extends MemoryVaultSecretRepository {
  updates = 0;

  override async update(
    ref: VaultSecretScopeRef,
    id: string,
    patch: UpdateVaultSecretInput,
  ): Promise<VaultSecretMeta | null> {
    this.updates += 1;
    return await super.update(ref, id, patch);
  }
}

describe('instance-secrets: описания записей vault (без ADR)', () => {
  let secrets: CountingSecrets;
  let descriptor: InstanceSecretDescriptor;

  const seed = async (
    description: string,
    createdBy: string | null,
  ): Promise<VaultSecretMeta> =>
    await secrets.create({
      name: descriptor.name,
      description,
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy,
    });

  beforeEach(() => {
    secrets = new CountingSecrets();
    descriptor = metricsTokenDescriptor(DATA_DIR);
  });

  it('описания, которые создаёт код, не содержат номеров решений', () => {
    expect(descriptor.description).not.toMatch(/ADR-/i);
    expect(descriptor.description).toBe('Bearer-токен доступа к GET /metrics');

    for (const profile of ['default', 'corp']) {
      const proxy = proxyPasswordDescriptor(DATA_DIR, profile);
      expect(proxy.description, profile).not.toMatch(/ADR-/i);
    }
    expect(proxyPasswordDescriptor(DATA_DIR, 'default').description)
      .toBe('Пароль Basic-аутентификации прокси (профиль default)');
    expect(proxyPasswordDescriptor(DATA_DIR, 'corp').description)
      .toBe('Пароль Basic-аутентификации прокси (профиль corp)');
  });

  it('bootstrap нормализует описание системной записи и не трогает значение', async () => {
    const meta = await seed('Bearer-токен GET /metrics (ADR-094)', 'system:instance');

    const result = await bootstrapInstanceSecret(secrets, descriptor, {
      readFile: () => SECRET_VALUE,
    });
    expect(result).toBe('exists');

    const after = await secrets.get(INSTANCE_REF, meta.id);
    expect(after?.description).toBe(descriptor.description);
    expect(after?.description).not.toMatch(/ADR-/i);
    // Значение не изменилось и не читалось на этом пути.
    expect(await secrets.reveal(INSTANCE_REF, meta.id)).toBe(SECRET_VALUE);
  });

  it('нормализация идемпотентна: повторный bootstrap не пишет запись', async () => {
    await seed('Bearer-токен GET /metrics (ADR-094)', 'system:instance');

    await bootstrapInstanceSecret(secrets, descriptor, { readFile: () => SECRET_VALUE });
    expect(secrets.updates).toBe(1);

    await bootstrapInstanceSecret(secrets, descriptor, { readFile: () => SECRET_VALUE });
    // Описания с `ADR-` больше нет — второй `update` не нужен.
    expect(secrets.updates).toBe(1);
  });

  it('описание пользовательской записи не переписывается', async () => {
    const meta = await seed('мой токен (ADR-094 — так написал человек)', 'local');

    const changed = await normalizeInstanceSecretDescription(
      secrets,
      descriptor,
      meta,
    );
    expect(changed).toBe(false);
    expect((await secrets.get(INSTANCE_REF, meta.id))?.description)
      .toBe('мой токен (ADR-094 — так написал человек)');
  });

  it('запись без упоминания решения и системная запись без описания не меняются', async () => {
    const clean = await seed('Bearer-токен доступа к GET /metrics', 'system:instance');
    expect(await normalizeInstanceSecretDescription(secrets, descriptor, clean)).toBe(false);

    const undocumented = await secrets.create({
      name: 'another-secret',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'system:instance',
    });
    expect(await normalizeInstanceSecretDescription(secrets, descriptor, undocumented)).toBe(false);
    // `update` не вызывался ни разу.
    expect(secrets.updates).toBe(0);
  });

  it('без порта секретов нормализация — no-op (не падает)', async () => {
    const meta = await seed('Bearer-токен GET /metrics (ADR-094)', 'system:instance');
    expect(await normalizeInstanceSecretDescription(undefined, descriptor, meta)).toBe(false);
  });

  it('нормализация не читает материал (нет reveal-вызовов)', async () => {
    const meta = await seed('Bearer-токен GET /metrics (ADR-094)', 'system:instance');
    let reveals = 0;
    const spy: VaultSecretRepository = Object.create(secrets) as VaultSecretRepository;
    spy.reveal = async (ref, id) => {
      reveals += 1;
      return await secrets.reveal(ref, id);
    };
    expect(await normalizeInstanceSecretDescription(spy, descriptor, meta)).toBe(true);
    expect(reveals).toBe(0);
  });
});
