/**
 * PROP-145 (фаза 5d): Authority-слой как **сужающее** подкрепление шва
 * `canUseSecret` — тесты гейта `createSecretAuthorityGate` и его стыка со швом.
 *
 * Что проверяется:
 * - **модель**: вид цели `secret` (`secret:<скоуп>/[<projectId>/]<имя>`),
 *   действие `use`, назначение → constraint `purposes`;
 * - **только сужение**: `deny` → `authority_denied`, `ask` →
 *   `authority_approval_required` + `requiresApproval`, `allow` ничего не
 *   добавляет; **`allow` в Authority при базовом запрете остаётся запретом**
 *   (слой даже не спрашивается);
 * - **режимы**: `shadow` — решение пишется в журнал, права не меняются;
 *   `enforced` — применяется; слой выключен/нет политики — решение базовое;
 * - **журнал**: цель — `secret:project/p1/<имя>` (по имени, не по id),
 *   контекст `{purpose, scope, projectId?}`, **значений секрета нет**;
 * - **fail-open надстройки**: ошибка гейта не меняет базовое решение.
 */
import { describe, expect, it, vi } from 'vitest';

import type { AuthorityGrant, AuthorityPolicy, VaultSecretMeta } from '@itphx/synth-shared';

import { AuthorityGuard } from '../engine/authority/guard.js';
import { MemoryAuthorityDecisionJournal } from '../storage/memory/authority-decision-journal.js';
import {
  canUseSecret,
  type CanUseSecretInput,
  type SecretAccessDeps,
  type SecretAuthorityRequest,
  type SecretConsumer,
  type SecretPrincipal,
  type SecretUseAuthorityGate,
} from './can-use-secret.js';
import { createSecretAuthorityGate, SECRET_USE_ACTION } from './secret-authority.js';

/** Метаданные записи vault: значение в решении не участвует. */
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

/** Проектная запись проекта `p1`. */
function projectMeta(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return meta({ scope: 'project', projectId: 'p1', ...overrides });
}

const admin: SecretPrincipal = { userId: 'admin', roles: ['ADMIN'] };
const user: SecretPrincipal = { userId: 'developer', roles: ['USER'] };

const instanceConsumer: SecretConsumer = { scope: 'instance', projectId: null };
const projectConsumer: SecretConsumer = { scope: 'project', projectId: 'p1' };

/** Политика инстанса с единственной ролью, несущей заданные гранты. */
function policyWith(grants: AuthorityGrant[], roleId = 'secret-policy'): AuthorityPolicy {
  return {
    actions: [
      { id: 'use', mutating: true, requires: [] },
      { id: 'read', mutating: false, requires: [] },
    ],
    roles: [{ id: roleId, domain: 'vault', grants }],
    targets: [],
    ceilings: [],
    agents: [],
  };
}

/** Guard Authority-слоя с журналом (enforced по умолчанию). */
function makeGuard(options: { policy?: AuthorityPolicy | null; shadow?: boolean } = {}) {
  const journal = new MemoryAuthorityDecisionJournal();
  const guard = new AuthorityGuard({
    enabled: true,
    shadow: options.shadow ?? false,
    journal,
    policy: options.policy ?? null,
  });
  return { journal, guard };
}

/** Шов `canUseSecret` с заданным гейтом Authority. */
function depsWith(
  authority: SecretUseAuthorityGate | undefined,
  canEdit = true,
): SecretAccessDeps {
  return {
    canEditProject: async () => canEdit,
    ...(authority ? { authority } : {}),
  };
}

/** Решение шва (по умолчанию — проектный секрет проекта `p1`, назначение `mcp`). */
function decide(
  authority: SecretUseAuthorityGate | undefined,
  overrides: {
    secret?: VaultSecretMeta;
    consumer?: SecretConsumer;
    principal?: SecretPrincipal;
    purpose?: CanUseSecretInput['purpose'];
    canEdit?: boolean;
  } = {},
) {
  return canUseSecret(
    {
      principal: overrides.principal ?? user,
      consumer: overrides.consumer ?? projectConsumer,
      secret: overrides.secret ?? projectMeta(),
      purpose: overrides.purpose ?? 'mcp',
    },
    depsWith(authority, overrides.canEdit ?? true),
  );
}

describe('createSecretAuthorityGate: модель цель × действие', () => {
  it('действие — `use`, цель — `secret:project/<projectId>/<имя>` (по имени, не по id)', async () => {
    const { journal, guard } = makeGuard({
      policy: policyWith([
        { action: 'use', targetPattern: 'secret:project/p1/gitverse-pat', effect: 'deny' },
      ]),
    });
    const gate = createSecretAuthorityGate({ guard });

    const outcome = await gate({
      principal: { userId: 'developer', roles: ['secret-policy'] },
      consumer: projectConsumer,
      secret: projectMeta(),
      purpose: 'mcp',
    });
    await guard.flush();

    expect(outcome).toEqual({ effect: 'deny', enforced: true });
    const entries = await journal.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.action).toBe(SECRET_USE_ACTION);
    expect(entries[0]!.target).toBe('secret:project/p1/gitverse-pat');
    // id записи (`sec_1`) в цель не попадает: грант «на имя» переживает пересоздание.
    expect(entries[0]!.target).not.toContain('sec_1');
  });

  it('instance-запись — цель `secret:instance/<имя>`', async () => {
    const { journal, guard } = makeGuard({
      policy: policyWith([{ action: 'use', targetPattern: 'secret:instance/*', effect: 'deny' }]),
    });
    const gate = createSecretAuthorityGate({ guard });

    const outcome = await gate({
      principal: { userId: 'developer', roles: ['secret-policy'] },
      consumer: instanceConsumer,
      secret: meta(),
      purpose: 'obfuscation',
    });
    await guard.flush();

    expect(outcome?.effect).toBe('deny');
    const entries = await journal.list();
    expect(entries[0]!.target).toBe('secret:instance/gitverse-pat');
    // Контекст журнала: назначение и скоуп, без projectId у instance-записи.
    expect(entries[0]!.secret).toEqual({ purpose: 'obfuscation', scope: 'instance' });
  });

  it('журнал: контекст `{purpose, scope, projectId}` — значения секрета нет', async () => {
    const { journal, guard } = makeGuard({
      policy: policyWith([
        { action: 'use', targetPattern: 'secret:project/p1/*', effect: 'deny' },
      ]),
    });
    const gate = createSecretAuthorityGate({ guard });

    await gate({
      principal: { userId: 'developer', roles: ['secret-policy'] },
      consumer: projectConsumer,
      secret: projectMeta({ description: 'PAT GitVerse' }),
      purpose: 'mcp',
    });
    await guard.flush();

    const [entry] = await journal.list();
    expect(entry!.secret).toEqual({ purpose: 'mcp', scope: 'project', projectId: 'p1' });
    // В записи нет ни значения, ни материала записи: только метаданные решения.
    const serialized = JSON.stringify(entry);
    for (const forbidden of ['valueEnc', 'value', 'mask:', 'sec_1']) {
      expect(serialized, `журнал не должен содержать «${forbidden}»`).not.toContain(forbidden);
    }
    expect(Object.keys(entry!.secret!).sort()).toEqual(['projectId', 'purpose', 'scope']);
  });

  it('неразрешённая цель (пустое имя) → `deny` (fail-closed, как у цели тула)', async () => {
    const { journal, guard } = makeGuard();
    const gate = createSecretAuthorityGate({ guard });

    const outcome = await gate({
      principal: { userId: 'developer', roles: [] },
      consumer: projectConsumer,
      secret: projectMeta({ name: '   ' }),
      purpose: 'mcp',
    });
    await guard.flush();

    expect(outcome?.effect).toBe('deny');
    const [entry] = await journal.list();
    expect(entry!.reason).toBe('unknown');
  });
});

describe('createSecretAuthorityGate: назначение (constraint `purposes`)', () => {
  it('грант с `purposes:[webhook]` не применяется к назначению `mcp`', async () => {
    const { guard } = makeGuard({
      policy: policyWith([
        {
          action: 'use',
          targetPattern: 'secret:project/p1/*',
          effect: 'deny',
          constraints: { purposes: ['webhook'] },
        },
      ]),
    });
    const gate = createSecretAuthorityGate({ guard });
    const principal: SecretPrincipal = { userId: 'developer', roles: ['secret-policy'] };

    const mcp = await gate({ principal, consumer: projectConsumer, secret: projectMeta(), purpose: 'mcp' });
    expect(mcp?.effect).toBe('allow');
    expect(mcp?.enforced).toBe(true);

    const webhook = await gate({
      principal,
      consumer: projectConsumer,
      secret: projectMeta(),
      purpose: 'webhook',
    });
    expect(webhook?.effect).toBe('deny');
  });

  it('грант без `purposes` назначением не ограничен', async () => {
    const { guard } = makeGuard({
      policy: policyWith([
        { action: 'use', targetPattern: 'secret:project/p1/*', effect: 'deny' },
      ]),
    });
    const gate = createSecretAuthorityGate({ guard });
    const principal: SecretPrincipal = { userId: 'developer', roles: ['secret-policy'] };

    for (const purpose of ['mcp', 'provider', 'webhook', 'proxy', 'tls', 'obfuscation'] as const) {
      const outcome = await gate({ principal, consumer: projectConsumer, secret: projectMeta(), purpose });
      expect(outcome?.effect, `назначение ${purpose}`).toBe('deny');
    }
  });
});

describe('createSecretAuthorityGate: режимы', () => {
  it('слой выключен (`enabled:false`) → гейт ничего не решает', async () => {
    const guard = new AuthorityGuard({ enabled: false, shadow: false });
    const gate = createSecretAuthorityGate({ guard });

    expect(await gate({
      principal: { userId: 'developer', roles: [] },
      consumer: projectConsumer,
      secret: projectMeta(),
      purpose: 'mcp',
    })).toBeUndefined();
  });

  it('нет политики → решение базовое (`allow`, ось сессии не сужает)', async () => {
    const { journal, guard } = makeGuard();
    const gate = createSecretAuthorityGate({ guard });

    const outcome = await gate({
      principal: { userId: 'developer', roles: [] },
      consumer: projectConsumer,
      secret: projectMeta(),
      purpose: 'mcp',
    });
    await guard.flush();

    expect(outcome).toEqual({ effect: 'allow', enforced: true });
    // Запись всё равно есть (слой активен) — по ней видно, что база не сужена.
    expect(await journal.list()).toHaveLength(1);
  });

  it('shadow: решение считается и пишется, но не применяется (`enforced:false`)', async () => {
    const { journal, guard } = makeGuard({
      shadow: true,
      policy: policyWith([
        { action: 'use', targetPattern: 'secret:project/p1/*', effect: 'deny' },
      ]),
    });
    const gate = createSecretAuthorityGate({ guard });

    const outcome = await gate({
      principal: { userId: 'developer', roles: ['secret-policy'] },
      consumer: projectConsumer,
      secret: projectMeta(),
      purpose: 'mcp',
    });
    await guard.flush();

    expect(outcome).toEqual({ effect: 'deny', enforced: false });
    const [entry] = await journal.list();
    expect(entry!.mode).toBe('shadow');
    expect(entry!.effect).toBe('deny');
    // Shadow-запись хранит решение базового правила для разбора миграции.
    expect(entry!.permissionEffect).toBe('allow');
  });

  it('enforced: запись помечена `enforced` и не несёт `permissionEffect`', async () => {
    const { journal, guard } = makeGuard({
      policy: policyWith([
        { action: 'use', targetPattern: 'secret:project/p1/*', effect: 'ask' },
      ]),
    });
    const gate = createSecretAuthorityGate({ guard });

    await gate({
      principal: { userId: 'developer', roles: ['secret-policy'] },
      consumer: projectConsumer,
      secret: projectMeta(),
      purpose: 'mcp',
    });
    await guard.flush();

    const [entry] = await journal.list();
    expect(entry!.mode).toBe('enforced');
    expect(entry!.permissionEffect).toBeUndefined();
    expect(entry!.effect).toBe('ask');
  });
});

describe('canUseSecret × Authority: порядок «база → Authority»', () => {
  it('enforced `deny` → `authority_denied` (база разрешила)', async () => {
    const { guard } = makeGuard({
      policy: policyWith([
        { action: 'use', targetPattern: 'secret:project/p1/*', effect: 'deny' },
      ]),
    });
    const gate = createSecretAuthorityGate({ guard });

    const decision = await decide(gate, { principal: { userId: 'developer', roles: ['secret-policy'] } });

    expect(decision).toEqual({ allowed: false, code: 'authority_denied' });
  });

  it('enforced `ask` → `authority_approval_required` + маркер `requiresApproval`', async () => {
    const { guard } = makeGuard({
      policy: policyWith([
        { action: 'use', targetPattern: 'secret:project/p1/*', effect: 'ask' },
      ]),
    });
    const gate = createSecretAuthorityGate({ guard });

    const decision = await decide(gate, { principal: { userId: 'developer', roles: ['secret-policy'] } });

    expect(decision).toEqual({
      allowed: false,
      code: 'authority_approval_required',
      requiresApproval: true,
    });
  });

  it('shadow `deny`: права не меняются (решение базовое)', async () => {
    const { journal, guard } = makeGuard({
      shadow: true,
      policy: policyWith([
        { action: 'use', targetPattern: 'secret:project/p1/*', effect: 'deny' },
      ]),
    });
    const gate = createSecretAuthorityGate({ guard });

    const decision = await decide(gate, { principal: { userId: 'developer', roles: ['secret-policy'] } });
    await guard.flush();

    expect(decision).toEqual({ allowed: true });
    const [entry] = await journal.list();
    expect(entry!.mode).toBe('shadow');
    expect(entry!.effect).toBe('deny');
  });

  it('нет политики → решение базовое (allow)', async () => {
    const { guard } = makeGuard();
    const decision = await decide(createSecretAuthorityGate({ guard }));
    expect(decision).toEqual({ allowed: true });
  });

  it('нет гейта (слой выключен) → решение базовое', async () => {
    expect(await decide(undefined)).toEqual({ allowed: true });
    expect(await decide(undefined, { canEdit: false })).toEqual({ allowed: false, code: 'no_grant' });
  });

  it('Authority `allow` при базовом запрете остаётся запретом (слой не спрашивается)', async () => {
    const gate = vi.fn(async () => ({ effect: 'allow', enforced: true }) as const);

    // Базовый запрет: пользователь без права изменения проекта.
    const decision = await decide(gate as unknown as SecretUseAuthorityGate, { canEdit: false });
    expect(decision).toEqual({ allowed: false, code: 'no_grant' });
    expect(gate).not.toHaveBeenCalled();

    // Непригодный материал — тоже база, гейт не спрашивается.
    const hashDecision = await decide(gate as unknown as SecretUseAuthorityGate, {
      secret: projectMeta({ kind: 'hash' }),
    });
    expect(hashDecision.code).toBe('hash_not_usable');
    expect(gate).not.toHaveBeenCalled();
  });

  it('ошибка гейта не меняет базовое решение (надстройка fail-open)', async () => {
    const gate: SecretUseAuthorityGate = () => {
      throw new Error('authority unavailable');
    };
    expect(await decide(gate)).toEqual({ allowed: true });

    const rejected: SecretUseAuthorityGate = async () => {
      throw new Error('authority unavailable');
    };
    expect(await decide(rejected)).toEqual({ allowed: true });
  });

  it('ADMIN проходит базовую проверку сквозным доступом — Authority спрашивается', async () => {
    const gate = vi.fn(async (_request: SecretAuthorityRequest) =>
      ({ effect: 'deny', enforced: true }) as const,
    );

    const decision = await decide(gate as unknown as SecretUseAuthorityGate, {
      principal: admin,
      secret: meta(),
      consumer: instanceConsumer,
      purpose: 'mcp',
    });

    expect(decision).toEqual({ allowed: false, code: 'authority_denied' });
    expect(gate).toHaveBeenCalledTimes(1);
    // В запрос к слою уходят метаданные записи, назначение и потребитель.
    const request = gate.mock.calls[0]![0];
    expect(request.purpose).toBe('mcp');
    expect(request.consumer).toEqual(instanceConsumer);
    expect(request.secret.name).toBe('gitverse-pat');
  });

  it('скоуп проверяется базой раньше Authority: чужой проект — `scope_mismatch`', async () => {
    const gate = vi.fn(async () => ({ effect: 'deny', enforced: true }) as const);

    const decision = await decide(gate as unknown as SecretUseAuthorityGate, {
      consumer: { scope: 'project', projectId: 'p2' },
    });

    expect(decision).toEqual({ allowed: false, code: 'scope_mismatch' });
    expect(gate).not.toHaveBeenCalled();
  });
});
