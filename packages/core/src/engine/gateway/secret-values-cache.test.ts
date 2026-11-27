/**
 * PROP-145 (шаг 4a): кэш значений vault для обфускации/деобфускации сессии.
 *
 * Проверяются четыре свойства `SecretValuesCache`:
 * 1. **отбор по правам** — значение получает только тот, кому `canUseSecret`
 *    разрешает (instance — сквозной доступ, project — право изменения проекта);
 *    `values` и `refsByValue` согласованы (для каждого значения есть ссылка);
 * 2. **TTL** — по истечении перечитывает; `invalidate(scope, projectId)` чистит
 *    только свой скоуп (чужой остаётся в кэше);
 * 3. **fail-closed** — нет принципала/права, порт бросил → пустой набор, без
 *    падения (обфускация продолжится паттерн-детектом);
 * 4. **значения не логируются** — в предупреждениях только id записи, даже если
 *    значение кэшу уже известно.
 *
 * Всё поверх `MemoryVaultSecretRepository` (герметично, без ФС и сети).
 */

import { describe, expect, it, vi } from 'vitest';
import type { Project, Session, VaultSecretMeta } from '@itphx/synth-shared';
import { ProjectRole } from '@itphx/synth-shared';

import { SECRET_VALUES_CACHE_TTL_MS, SecretValuesCache } from './secret-values-cache.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';

/** Значения секретов: не должны утекать ни в логи, ни в ссылки. */
const INSTANCE_VALUE = 'instance-token-CorrectHorse';
const PROJECT_VALUE = 'project-token-PurpleMonkey';
const SECOND_INSTANCE_VALUE = 'instance-token-SecondEntry';
const SECOND_PROJECT_VALUE = 'project-token-SecondEntry';

const PROJECT_ID = 'proj-1';
const OWNER_ID = 'owner-1';

/** Минимальная сессия: `resolveForSession` читает только владельца и проект. */
function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    sessionOrigin: 'user',
    userId: OWNER_ID,
    projectId: PROJECT_ID,
    messages: [],
    pendingMessages: [],
    checkpoints: [],
    stickyNotes: [],
    references: [],
    status: {},
    settings: {},
    ...overrides,
  } as unknown as Session;
}

/** Проект, где `OWNER_ID` — владелец (право изменения содержимого). */
function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: PROJECT_ID,
    name: 'project',
    ownerId: OWNER_ID,
    members: { [OWNER_ID]: ProjectRole.OWNER },
    description: '',
    currentTask: '',
    invariants: '',
    statusMessages: [],
    log: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as unknown as Project;
}

/** Хранилище с двумя секретами: instance и проектный. */
async function makeVault(): Promise<{
  vault: MemoryVaultSecretRepository;
  instanceMeta: VaultSecretMeta;
  projectMeta: VaultSecretMeta;
}> {
  const vault = new MemoryVaultSecretRepository();
  const instanceMeta = await vault.create({
    name: 'instance-token',
    scope: 'instance',
    kind: 'token',
    value: INSTANCE_VALUE,
    createdBy: null,
  });
  const projectMeta = await vault.create({
    name: 'project-token',
    scope: 'project',
    projectId: PROJECT_ID,
    kind: 'token',
    value: PROJECT_VALUE,
    createdBy: null,
  });
  return { vault, instanceMeta, projectMeta };
}

describe('SecretValuesCache.resolveForSession: отбор по правам', () => {
  it('ADMIN получает instance- и проектный секрет; refsByValue согласован со значениями', async () => {
    const { vault, instanceMeta, projectMeta } = await makeVault();
    const cache = new SecretValuesCache({
      secrets: vault,
      loadProject: async () => makeProject(),
      resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
    });

    const result = await cache.resolveForSession(makeSession());

    expect([...result.values].sort()).toEqual([INSTANCE_VALUE, PROJECT_VALUE].sort());
    expect(result.refsByValue.size).toBe(2);
    // Каждому значению соответствует ссылка на **свою** запись vault.
    // ADR-153 §2: карта несёт имя записи — из него собирается адрес v2-токена.
    expect(result.refsByValue.get(INSTANCE_VALUE)).toEqual({
      scope: 'instance',
      projectId: null,
      secretId: instanceMeta.id,
      name: 'instance-token',
    });
    expect(result.refsByValue.get(PROJECT_VALUE)).toEqual({
      scope: 'project',
      projectId: PROJECT_ID,
      secretId: projectMeta.id,
      name: 'project-token',
    });
    // В ссылках значений нет — только адрес записи.
    expect(JSON.stringify([...result.refsByValue.values()])).not.toContain(INSTANCE_VALUE);
    expect(JSON.stringify([...result.refsByValue.values()])).not.toContain(PROJECT_VALUE);
  });

  it('участник проекта без сквозных ролей: только проектный секрет (instance — no_grant)', async () => {
    const { vault, projectMeta } = await makeVault();
    const cache = new SecretValuesCache({
      secrets: vault,
      loadProject: async () => makeProject(),
      resolvePrincipal: () => ({ userId: OWNER_ID, roles: ['USER'] }),
    });

    const result = await cache.resolveForSession(makeSession());

    expect(result.values).toEqual([PROJECT_VALUE]);
    expect(result.refsByValue.get(PROJECT_VALUE)).toEqual({
      scope: 'project',
      projectId: PROJECT_ID,
      secretId: projectMeta.id,
      name: 'project-token',
    });
  });

  it('чужой пользователь: значений нет (ни проектных, ни instance)', async () => {
    const { vault } = await makeVault();
    const cache = new SecretValuesCache({
      secrets: vault,
      loadProject: async () => makeProject(),
      resolvePrincipal: () => ({ userId: 'stranger', roles: ['USER'] }),
    });

    const result = await cache.resolveForSession(makeSession({ userId: 'stranger' }));

    expect(result.values).toEqual([]);
    expect(result.refsByValue.size).toBe(0);
  });

  it('standalone: локальный владелец инстанса — ADMIN (инвариант 19)', async () => {
    const { vault } = await makeVault();
    const cache = new SecretValuesCache({
      secrets: vault,
      loadProject: async () => null,
      instanceMode: 'standalone',
    });

    const result = await cache.resolveForSession(makeSession({ userId: 'local', projectId: undefined }));

    expect(result.values).toEqual([INSTANCE_VALUE]);
  });

  it('managed: без `resolvePrincipal` роль неизвестна — instance-секрет не отдаётся (fail-closed)', async () => {
    const { vault } = await makeVault();
    const cache = new SecretValuesCache({
      secrets: vault,
      loadProject: async () => null,
      instanceMode: 'managed',
    });

    const result = await cache.resolveForSession(makeSession({ userId: 'u1', projectId: undefined }));

    expect(result.values).toEqual([]);
  });
});

describe('SecretValuesCache: TTL и инвалидация', () => {
  it('по истечении TTL перечитывает секреты скоупа', async () => {
    const { vault } = await makeVault();
    let now = 1_000_000;
    const cache = new SecretValuesCache({
      secrets: vault,
      loadProject: async () => makeProject(),
      resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
      now: () => now,
    });
    const session = makeSession();

    expect((await cache.resolveForSession(session)).values).toContain(INSTANCE_VALUE);

    // Новый секрет в том же скоупе: до истечения TTL кэш его не видит...
    await vault.create({
      name: 'instance-token-2',
      scope: 'instance',
      kind: 'token',
      value: SECOND_INSTANCE_VALUE,
      createdBy: null,
    });
    expect((await cache.resolveForSession(session)).values).not.toContain(SECOND_INSTANCE_VALUE);

    // ...после истечения — перечитывает и видит.
    now += SECRET_VALUES_CACHE_TTL_MS + 1;
    expect((await cache.resolveForSession(session)).values).toContain(SECOND_INSTANCE_VALUE);
  });

  it('invalidate(scope, projectId) сбрасывает только нужный скоуп', async () => {
    const { vault } = await makeVault();
    const now = 1_000_000;
    const cache = new SecretValuesCache({
      secrets: vault,
      loadProject: async () => makeProject(),
      resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
      now: () => now,
    });
    const session = makeSession();

    await cache.resolveForSession(session);
    await vault.create({
      name: 'instance-token-2',
      scope: 'instance',
      kind: 'token',
      value: SECOND_INSTANCE_VALUE,
      createdBy: null,
    });
    await vault.create({
      name: 'project-token-2',
      scope: 'project',
      projectId: PROJECT_ID,
      kind: 'token',
      value: SECOND_PROJECT_VALUE,
      createdBy: null,
    });

    // Время не двигалось: без инвалидации обоих новых значений не видно.
    expect((await cache.resolveForSession(session)).values).toEqual(
      expect.not.arrayContaining([SECOND_INSTANCE_VALUE, SECOND_PROJECT_VALUE]),
    );

    cache.invalidate('instance');
    const afterInstance = await cache.resolveForSession(session);
    expect(afterInstance.values).toContain(SECOND_INSTANCE_VALUE);
    // Проектный скоуп остался в кэше.
    expect(afterInstance.values).not.toContain(SECOND_PROJECT_VALUE);

    cache.invalidate('project', PROJECT_ID);
    const afterProject = await cache.resolveForSession(session);
    expect(afterProject.values).toContain(SECOND_PROJECT_VALUE);
    expect(afterProject.values).toContain(SECOND_INSTANCE_VALUE);
  });

  it('invalidate чужого проекта не трогает свой скоуп; invalidateAll чистит всё', async () => {
    const { vault } = await makeVault();
    const now = 1_000_000;
    const cache = new SecretValuesCache({
      secrets: vault,
      loadProject: async () => makeProject(),
      resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
      now: () => now,
    });
    const session = makeSession();
    await cache.resolveForSession(session);
    expect(cache.size().selections).toBe(2);

    cache.invalidate('project', 'other-project');
    expect(cache.size().selections).toBe(2);

    cache.invalidateAll();
    expect(cache.size()).toEqual({ selections: 0, values: 0 });
  });
});

describe('SecretValuesCache: fail-closed и логи', () => {
  it('принципал не определился → пустой набор без обращения к порту', async () => {
    const { vault } = await makeVault();
    const listSpy = vi.spyOn(vault, 'list');
    const cache = new SecretValuesCache({
      secrets: vault,
      resolvePrincipal: () => null,
    });

    const result = await cache.resolveForSession(makeSession());

    expect(result.values).toEqual([]);
    expect(result.refsByValue.size).toBe(0);
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('порт бросил на list → пустой набор, предупреждение без падения', async () => {
    const warns: string[] = [];
    const broken = {
      list: async () => {
        throw new Error('нет соединения с БД');
      },
    } as unknown as VaultSecretRepository;
    const cache = new SecretValuesCache({
      secrets: broken,
      resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
      onWarn: (message) => warns.push(message),
    });

    const result = await cache.resolveForSession(makeSession({ projectId: undefined }));

    expect(result.values).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('нет соединения с БД');
  });

  it('порт бросил на reveal → значение не попадает в набор', async () => {
    const { vault } = await makeVault();
    vi.spyOn(vault, 'reveal').mockRejectedValue(new Error('decrypt_failed'));
    const warns: string[] = [];
    const cache = new SecretValuesCache({
      secrets: vault,
      resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
      onWarn: (message) => warns.push(message),
    });

    const result = await cache.resolveForSession(makeSession({ projectId: undefined }));

    expect(result.values).toEqual([]);
    expect(warns.some((message) => message.includes('decrypt_failed'))).toBe(true);
  });

  it('значения не попадают в лог: в предупреждении только id записи', async () => {
    const { vault, instanceMeta } = await makeVault();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let now = 1_000_000;
      const cache = new SecretValuesCache({
        secrets: vault,
        resolvePrincipal: () => ({ userId: 'root', roles: ['ADMIN'] }),
        now: () => now,
      });
      const session = makeSession({ projectId: undefined });

      // Успешный проход: значение известно кэшу, но лог пуст.
      expect((await cache.resolveForSession(session)).values).toEqual([INSTANCE_VALUE]);
      expect(warnSpy).not.toHaveBeenCalled();

      // Порт сломался после инвалидации — в лог уходит id записи, не значение.
      vi.spyOn(vault, 'reveal').mockRejectedValue(new Error('decrypt_failed'));
      now += SECRET_VALUES_CACHE_TTL_MS + 1;
      cache.invalidate('instance');
      expect((await cache.resolveForSession(session)).values).toEqual([]);

      const logged = warnSpy.mock.calls.flat().join('\n');
      expect(logged).toContain(instanceMeta.id);
      expect(logged).not.toContain(INSTANCE_VALUE);
      expect(logged).not.toContain(PROJECT_VALUE);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
