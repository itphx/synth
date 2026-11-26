/**
 * PROP-145: шов `canUseSecret` — матрица решений «вправе ли этот потребитель
 * использовать этот секрет».
 *
 * Проверяется **правило**, а не его вызовы: решение принимается по метаданным
 * секрета (значение не участвует) и скоупу, права — через резолверы `deps`.
 *
 * Ключевые инварианты:
 * - `hash` необратим → `hash_not_usable` (роль не спасает: подставить нечего);
 * - истёкший материал → `expired` (роль не спасает: истёкший токен невалиден);
 * - скоуп fail-closed: instance-потребитель не видит проектный секрет,
 *   проектный — секрет чужого проекта (`scope_mismatch`);
 * - instance-секрет — только сквозной доступ `ADMIN`/`LEAD` (`no_grant` прочим);
 * - проектный секрет — сквозной доступ либо **право изменения** своего проекта;
 * - порядок проверок: пригодность материала (вид → срок → скоуп) **до** прав.
 */
import { describe, it, expect, vi } from 'vitest';
import type { VaultSecretMeta } from '@itphx/synth-shared';
import {
  canUseSecret,
  type CanUseSecretInput,
  type SecretAccessDeps,
  type SecretConsumer,
  type SecretPrincipal,
} from './can-use-secret.js';

/** Метаданные секрета: значение в решении не участвует, поэтому маска фиктивная. */
function meta(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return {
    id: 'sec_1',
    name: 'gitverse-pat',
    scope: 'instance',
    projectId: null,
    kind: 'token',
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    mask: 'mask:0000',
    hasRefresh: false,
    state: 'active',
    initialized: true,
    revealable: true,
    ...overrides,
  };
}

/** Проектный секрет проекта `p1`. */
function projectMeta(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return meta({ scope: 'project', projectId: 'p1', ...overrides });
}

const admin: SecretPrincipal = { userId: 'admin', roles: ['ADMIN'] };
const lead: SecretPrincipal = { userId: 'lead', roles: ['LEAD'] };
const user: SecretPrincipal = { userId: 'developer', roles: ['USER'] };
const anon: SecretPrincipal = { userId: '', roles: [] };

const instanceConsumer: SecretConsumer = { scope: 'instance', projectId: null };
const projectConsumer = (projectId: string | null = 'p1'): SecretConsumer => ({
  scope: 'project',
  projectId,
});

/** Резолверы права: по умолчанию — «права на проект нет». */
function deps(canEdit = false): SecretAccessDeps & {
  canEditProject: ReturnType<typeof vi.fn>;
} {
  return {
    canEditProject: vi.fn(async () => canEdit),
  } as unknown as SecretAccessDeps & { canEditProject: ReturnType<typeof vi.fn> };
}

/** Решение шва для одной комбинации. */
function decide(
  secret: VaultSecretMeta,
  consumer: SecretConsumer,
  principal: SecretPrincipal = user,
  accessDeps: SecretAccessDeps = deps(),
  purpose: CanUseSecretInput['purpose'] = 'mcp',
) {
  return canUseSecret(
    { principal, consumer, secret, purpose },
    accessDeps,
  );
}

describe('canUseSecret: instance-секрет', () => {
  it('ADMIN → allow', async () => {
    const decision = await decide(meta(), instanceConsumer, admin);
    expect(decision).toEqual({ allowed: true });
  });

  it('LEAD → allow (сквозной доступ инстанса, ADR-089)', async () => {
    const decision = await decide(meta(), instanceConsumer, lead);
    expect(decision.allowed).toBe(true);
  });

  it('роль в нижнем регистре считается той же ролью', async () => {
    const decision = await decide(meta(), instanceConsumer, { userId: 'a', roles: ['admin'] });
    expect(decision.allowed).toBe(true);
  });

  it('USER → no_grant (общий секрет инстанса пользователю не выдаётся)', async () => {
    const accessDeps = deps(true);
    const decision = await decide(meta(), instanceConsumer, user, accessDeps);
    expect(decision).toEqual({ allowed: false, code: 'no_grant' });
    // Право на проект тут ни при чём: проектного секрета в решении нет.
    expect(accessDeps.canEditProject).not.toHaveBeenCalled();
  });

  it('без ролей → no_grant', async () => {
    const decision = await decide(meta(), instanceConsumer, anon);
    expect(decision.code).toBe('no_grant');
  });

  it('проектный потребитель тоже получает instance-секрет только сквозным доступом', async () => {
    expect((await decide(meta(), projectConsumer('p1'), admin)).allowed).toBe(true);
    expect((await decide(meta(), projectConsumer('p1'), user)).code).toBe('no_grant');
  });
});

describe('canUseSecret: project-секрет', () => {
  it('ADMIN → allow', async () => {
    const decision = await decide(projectMeta(), projectConsumer('p1'), admin);
    expect(decision).toEqual({ allowed: true });
  });

  it('LEAD → allow', async () => {
    const decision = await decide(projectMeta(), projectConsumer('p1'), lead);
    expect(decision.allowed).toBe(true);
  });

  it('USER + canEditProject=true → allow (право изменения своего проекта)', async () => {
    const accessDeps = deps(true);
    const decision = await decide(projectMeta(), projectConsumer('p1'), user, accessDeps);
    expect(decision.allowed).toBe(true);
    expect(accessDeps.canEditProject).toHaveBeenCalledWith('p1', 'developer');
  });

  it('USER + canEditProject=false → no_grant', async () => {
    const decision = await decide(projectMeta(), projectConsumer('p1'), user, deps(false));
    expect(decision).toEqual({ allowed: false, code: 'no_grant' });
  });

  it('резолвер права упал → отказ не превращается в allow', async () => {
    const accessDeps: SecretAccessDeps = {
      canEditProject: async () => {
        throw new Error('rbac unavailable');
      },
    };
    await expect(decide(projectMeta(), projectConsumer('p1'), user, accessDeps)).rejects.toThrow(
      'rbac unavailable',
    );
  });

  it('ADMIN проходит без обращения к проекту (сквозной доступ не требует резолвера)', async () => {
    const accessDeps = deps(false);
    const decision = await decide(projectMeta(), projectConsumer('p1'), admin, accessDeps);
    expect(decision.allowed).toBe(true);
    expect(accessDeps.canEditProject).not.toHaveBeenCalled();
  });

  it('битые данные: секрет без projectId не совпадает ни с одним потребителем → scope_mismatch', async () => {
    const accessDeps = deps(true);
    const decision = await decide(projectMeta({ projectId: null }), projectConsumer('p1'), user, accessDeps);
    expect(decision.code).toBe('scope_mismatch');
    expect(accessDeps.canEditProject).not.toHaveBeenCalled();
  });

  it('битые данные: пустые projectId у секрета и потребителя → scope_mismatch (fail-closed)', async () => {
    const accessDeps = deps(true);
    const decision = await decide(
      projectMeta({ projectId: '' }),
      { scope: 'project', projectId: '' },
      user,
      accessDeps,
    );
    expect(decision.code).toBe('scope_mismatch');
    expect(accessDeps.canEditProject).not.toHaveBeenCalled();
  });

  it('битый принципал (пустой userId) → no_grant, право не запрашивается', async () => {
    const accessDeps = deps(true);
    const decision = await decide(projectMeta(), projectConsumer('p1'), anon, accessDeps);
    expect(decision.code).toBe('no_grant');
    expect(accessDeps.canEditProject).not.toHaveBeenCalled();
  });
});

describe('canUseSecret: скоуп (fail-closed)', () => {
  it('instance-потребитель + проектный секрет → scope_mismatch (даже для ADMIN)', async () => {
    const accessDeps = deps(true);
    const decision = await decide(projectMeta(), instanceConsumer, admin, accessDeps);
    expect(decision).toEqual({ allowed: false, code: 'scope_mismatch' });
    expect(accessDeps.canEditProject).not.toHaveBeenCalled();
  });

  it('проектный потребитель + секрет другого проекта → scope_mismatch', async () => {
    const accessDeps = deps(true);
    const decision = await decide(projectMeta(), projectConsumer('p2'), user, accessDeps);
    expect(decision).toEqual({ allowed: false, code: 'scope_mismatch' });
    expect(accessDeps.canEditProject).not.toHaveBeenCalled();
  });

  it('проектный потребитель без projectId → scope_mismatch', async () => {
    const decision = await decide(projectMeta(), projectConsumer(null), user);
    expect(decision.code).toBe('scope_mismatch');
  });

  it('скоуп проверяется раньше прав: USER + проектный секрет чужого проекта — не no_grant', async () => {
    const decision = await decide(projectMeta(), projectConsumer('p2'), user, deps(true));
    expect(decision.code).toBe('scope_mismatch');
  });

  it('пустой projectId секрета против непустого потребителя → scope_mismatch', async () => {
    const decision = await decide(projectMeta({ projectId: '' }), projectConsumer('p1'), user);
    expect(decision.code).toBe('scope_mismatch');
  });
});

describe('canUseSecret: необратимый hash', () => {
  it('hash → hash_not_usable', async () => {
    const accessDeps = deps(true);
    const decision = await decide(meta({ kind: 'hash', revealable: false }), instanceConsumer, admin, accessDeps);
    expect(decision).toEqual({ allowed: false, code: 'hash_not_usable' });
    expect(accessDeps.canEditProject).not.toHaveBeenCalled();
  });

  it('hash проверяется раньше срока: истёкший hash — всё равно hash_not_usable', async () => {
    const decision = await decide(
      meta({ kind: 'hash', expiresAt: '2020-01-01T00:00:00.000Z' }),
      instanceConsumer,
      admin,
    );
    expect(decision.code).toBe('hash_not_usable');
  });

  it('hash проверяется раньше скоупа: проектный hash для instance-потребителя — hash_not_usable', async () => {
    const decision = await decide(
      projectMeta({ kind: 'hash' }),
      instanceConsumer,
      admin,
    );
    expect(decision.code).toBe('hash_not_usable');
  });

  it('hash проектного секрета не даёт allow даже с правом изменения проекта', async () => {
    const decision = await decide(projectMeta({ kind: 'hash' }), projectConsumer('p1'), user, deps(true));
    expect(decision.code).toBe('hash_not_usable');
  });

  it('остальные виды (token/basic/oauth2/dsn/pem/keypair) обратимы — решение идёт по правам', async () => {
    for (const kind of ['token', 'basic', 'oauth2', 'dsn', 'pem', 'keypair'] as const) {
      const decision = await decide(meta({ kind }), instanceConsumer, admin);
      expect(decision, `вид ${kind}`).toEqual({ allowed: true });
    }
  });
});

describe('canUseSecret: состояние записи (ADR-151)', () => {
  it('pending (материала нет) → not_initialized, даже для ADMIN', async () => {
    const accessDeps = deps(true);
    const decision = await decide(
      meta({ state: 'pending', initialized: false, mask: '' }),
      instanceConsumer,
      admin,
      accessDeps,
    );
    expect(decision).toEqual({ allowed: false, code: 'not_initialized' });
    // Права не считаются: подставлять всё равно нечего.
    expect(accessDeps.canEditProject).not.toHaveBeenCalled();
  });

  it('revoked → revoked (даже для ADMIN и владельца проекта)', async () => {
    const revoked = meta({ state: 'revoked', revokedAt: '2026-05-01T00:00:00.000Z' });
    expect(await decide(revoked, instanceConsumer, admin)).toEqual({
      allowed: false,
      code: 'revoked',
    });
    const projectRevoked = projectMeta({
      state: 'revoked',
      revokedAt: '2026-05-01T00:00:00.000Z',
    });
    expect((await decide(projectRevoked, projectConsumer('p1'), user, deps(true))).code).toBe(
      'revoked',
    );
  });

  it('active → решение идёт по правам (ADMIN — allow, USER — no_grant)', async () => {
    const active = meta({ state: 'active', initialized: true });
    expect(await decide(active, instanceConsumer, admin)).toEqual({ allowed: true });
    expect((await decide(active, instanceConsumer, user)).code).toBe('no_grant');
  });

  it('expired → expired (после pending/hash, но до скоупа и прав)', async () => {
    const expired = projectMeta({ state: 'expired', expiresAt: '2000-01-01' });
    expect((await decide(expired, instanceConsumer, admin)).code).toBe('expired');
  });

  it('приоритет: revoked > pending > hash > expired', async () => {
    // revoked поверх всего.
    expect(
      (
        await decide(
          meta({
            state: 'revoked',
            revokedAt: '2026-05-01T00:00:00.000Z',
            initialized: false,
            kind: 'hash',
            expiresAt: '2000-01-01',
          }),
          instanceConsumer,
          admin,
        )
      ).code,
    ).toBe('revoked');
    // pending важнее hash и срока.
    expect(
      (
        await decide(
          meta({ state: 'pending', initialized: false, kind: 'hash', expiresAt: '2000-01-01' }),
          instanceConsumer,
          admin,
        )
      ).code,
    ).toBe('not_initialized');
    // hash важнее срока (как и было до ADR-151).
    expect(
      (
        await decide(
          meta({ kind: 'hash', expiresAt: '2000-01-01' }),
          instanceConsumer,
          admin,
        )
      ).code,
    ).toBe('hash_not_usable');
  });

  it('состояние пересчитывается по данным, а не берётся из `state` вслепую', async () => {
    // Метаданные утверждают «active», но срока нет значения: б/у материал — revoked.
    const staleRevoked = meta({
      state: 'active',
      initialized: true,
      revokedAt: '2026-05-01T00:00:00.000Z',
    });
    expect((await decide(staleRevoked, instanceConsumer, admin)).code).toBe('revoked');
    // И наоборот: `state: 'active'` без материала — всё равно pending.
    const staleActive = meta({ state: 'active', initialized: false });
    expect((await decide(staleActive, instanceConsumer, admin)).code).toBe('not_initialized');
  });
});

describe('canUseSecret: срок действия', () => {
  it('expiresAt в прошлом → expired (даже для ADMIN)', async () => {
    const decision = await decide(
      meta({ expiresAt: '2020-01-01T00:00:00.000Z' }),
      instanceConsumer,
      admin,
    );
    expect(decision).toEqual({ allowed: false, code: 'expired' });
  });

  it('expiresAt в будущем → allow', async () => {
    const decision = await decide(
      meta({ expiresAt: '2999-01-01T00:00:00.000Z' }),
      instanceConsumer,
      admin,
    );
    expect(decision.allowed).toBe(true);
  });

  it('срок проверяется раньше скоупа: истёкший проектный секрет для instance-потребителя — expired', async () => {
    const decision = await decide(
      projectMeta({ expiresAt: '2020-01-01T00:00:00.000Z' }),
      instanceConsumer,
      admin,
    );
    expect(decision.code).toBe('expired');
  });

  it('срок проверяется раньше прав: истёкший секрет не становится allow от права проекта', async () => {
    const accessDeps = deps(true);
    const decision = await decide(
      projectMeta({ expiresAt: '2020-01-01T00:00:00.000Z' }),
      projectConsumer('p1'),
      user,
      accessDeps,
    );
    expect(decision.code).toBe('expired');
    expect(accessDeps.canEditProject).not.toHaveBeenCalled();
  });

  it('битая дата трактуется как истёкший материал (fail-closed)', async () => {
    const decision = await decide(meta({ expiresAt: 'не-дата' }), instanceConsumer, admin);
    expect(decision.code).toBe('expired');
  });

  it('без expiresAt срок не ограничен', async () => {
    const decision = await decide(meta(), instanceConsumer, admin);
    expect(decision).toEqual({ allowed: true });
  });
});

describe('canUseSecret: контракт решения', () => {
  it('allow не несёт кода отказа', async () => {
    const decision = await decide(meta(), instanceConsumer, admin);
    expect(decision.allowed).toBe(true);
    expect(decision.code).toBeUndefined();
  });

  it('`revoked` возвращается только при реальном отзыве (revokedAt), прочие комбинации — нет', async () => {
    const cases: Array<[VaultSecretMeta, SecretConsumer, SecretPrincipal]> = [
      [meta(), instanceConsumer, admin],
      [meta(), instanceConsumer, user],
      [projectMeta(), projectConsumer('p1'), user],
      [projectMeta(), projectConsumer('p2'), admin],
      [meta({ kind: 'hash' }), instanceConsumer, admin],
      [meta({ expiresAt: '2020-01-01T00:00:00.000Z' }), instanceConsumer, admin],
    ];
    for (const [secret, consumer, principal] of cases) {
      const decision = await decide(secret, consumer, principal, deps(true));
      expect(decision.code).not.toBe('revoked');
    }
    // Отзыв задан данными (`revokedAt`) — код возвращается.
    const revoked = await decide(
      meta({ revokedAt: '2026-05-01T00:00:00.000Z' }),
      instanceConsumer,
      admin,
      deps(true),
    );
    expect(revoked.code).toBe('revoked');
  });

  it('назначение (`purpose`) не меняет правило шага 2a', async () => {
    for (const purpose of ['mcp', 'provider', 'webhook', 'proxy', 'tls', 'obfuscation'] as const) {
      const denied = await decide(meta(), instanceConsumer, user, deps(), purpose);
      expect(denied, `purpose ${purpose}`).toEqual({ allowed: false, code: 'no_grant' });
      const allowed = await decide(meta(), instanceConsumer, admin, deps(), purpose);
      expect(allowed, `purpose ${purpose}`).toEqual({ allowed: true });
    }
  });

  it('побочных эффектов нет: метаданные секрета не мутируются', async () => {
    const secret = projectMeta();
    const snapshot = structuredClone(secret);
    await decide(secret, projectConsumer('p1'), user, deps(true));
    expect(secret).toEqual(snapshot);
  });
});
