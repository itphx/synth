/**
 * PROP-145 (фаза 4b): TTL-чистка **авто-секретов** обфускации
 * (`pruneAutoCapturedSecrets`, `security/vault-gc.ts`).
 *
 * Авто-захват создаёт записи vault без действия человека, поэтому у них есть
 * срок жизни. Удаление требует **трёх** условий одновременно:
 * 1. запись создана слоем обфускации (`createdBy: 'system:obfuscation'`) —
 *    человеческих секретов TTL не касается никогда;
 * 2. возраст (`lastUsedAt ?? createdAt`) больше TTL; `0` — «не чистить»;
 * 3. на запись никто не ссылается: реестр MCP (`auth.kind: 'secret'`,
 *    `config.envSecrets`) и сессии (`Session.obfuscationRefs` — обратный индекс
 *    `security/vault-refs.ts`, считает вызывающий и передаёт в `sessionRefs`).
 *
 * PROP-145 (закрытие долга фазы 4b): раньше ссылки сессий не учитывались и
 * просроченная запись, на которую ссылается старая сессия, удалялась. Теперь
 * такая запись защищена — это и проверяется ниже (со ссылкой — остаётся, без
 * ссылки — удаляется).
 *
 * Значения секретов не читаются и не логируются: проверяется, что ни отчёт, ни
 * журнал не содержат материала записи.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { VAULT_AUTO_CAPTURE_CREATED_BY } from '@itphx/synth-shared';

import { MemorySecurityAuditRepository } from '../storage/memory/security-audit.js';
import { MemoryVaultSecretRepository } from '../storage/memory/vault-secrets.js';
import type { McpRegistryRepository } from '../storage/ports/mcp-registry-repository.js';
import {
  DEFAULT_VAULT_AUTO_CAPTURE_TTL_DAYS,
  VAULT_GC_ACTOR,
  pruneAutoCapturedSecrets,
} from './vault-gc.js';
import { collectSessionSecretRefs } from './vault-refs.js';

/** Стаб реестра MCP: проверке нужен только `list()` (форма ссылок — в `config`). */
function registry(entries: readonly unknown[] = []): McpRegistryRepository {
  return { list: async () => entries } as unknown as McpRegistryRepository;
}

interface Seeded {
  secrets: MemoryVaultSecretRepository;
  audit: MemorySecurityAuditRepository;
  /** Просроченная авто-запись (создана 60 суток назад). */
  oldId: string;
  /** Свежая авто-запись (создана 4 суток назад). */
  freshId: string;
  /** Человеческая запись того же возраста, что и просроченная (не авто). */
  humanId: string;
}

/**
 * Три записи с разным возрастом и автором; «сейчас» — 2026-03-01T00:00:00Z.
 * Таймеры остаются поддельными (системное время зафиксировано), чтобы
 * `pruneAutoCapturedSecrets` видел ровно тот же момент — иначе тест зависел бы
 * от даты прогона.
 */
async function seed(): Promise<Seeded> {
  const secrets = new MemoryVaultSecretRepository();
  const audit = new MemorySecurityAuditRepository();

  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  const old = await secrets.create({
    name: 'auto-old',
    scope: 'instance',
    kind: 'token',
    value: 'v1-secret-value',
    createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
  });
  const human = await secrets.create({
    name: 'human-old',
    scope: 'instance',
    kind: 'token',
    value: 'v2-secret-value',
    createdBy: 'local',
  });

  vi.setSystemTime(new Date('2026-02-25T00:00:00.000Z'));
  const fresh = await secrets.create({
    name: 'auto-fresh',
    scope: 'instance',
    kind: 'token',
    value: 'v3-secret-value',
    createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
  });

  vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));
  return { secrets, audit, oldId: old.id, freshId: fresh.id, humanId: human.id };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('pruneAutoCapturedSecrets: TTL-чистка авто-секретов (PROP-145 фаза 4b)', () => {
  it('удаляет просроченные авто-записи без ссылок; человеческие не трогает', async () => {
    const { secrets, audit, oldId, freshId, humanId } = await seed();

    const result = await pruneAutoCapturedSecrets({
      secrets,
      mcpRegistry: registry(),
      audit,
      ttlDays: 30,
    });

    // `total`/`expired` считаются только по авто-записям: человеческая в счёт не идёт.
    expect(result).toEqual({ total: 2, expired: 1, removed: 1, dryRun: false });
    const left = (await secrets.listRawAll()).map((secret) => secret.id);
    expect(left).toHaveLength(2);
    expect(left).not.toContain(oldId);
    expect(left).toEqual(expect.arrayContaining([freshId, humanId]));
  });

  it('журнал: action=remove, actor=system:gc, значения нет', async () => {
    const { secrets, audit } = await seed();

    await pruneAutoCapturedSecrets({ secrets, mcpRegistry: registry(), audit, ttlDays: 30 });

    const journal = await audit.list({ scope: 'vault' });
    expect(journal).toHaveLength(1);
    expect(journal[0]?.action).toBe('remove');
    expect(journal[0]?.actor).toBe('system:gc');
    expect(VAULT_GC_ACTOR).toBe('system:gc');
    // В журнале — id/имя/скоуп записи и причина, но не материал.
    expect(journal[0]?.after).toEqual({ reason: 'auto_capture_ttl', ttlDays: 30 });
    expect(JSON.stringify(journal)).not.toContain('v1-secret-value');
  });

  it('dryRun: только отчёт, запись остаётся и журнал не пишется', async () => {
    const { secrets, audit, oldId } = await seed();

    const result = await pruneAutoCapturedSecrets({
      secrets,
      mcpRegistry: registry(),
      ttlDays: 30,
      dryRun: true,
      audit,
    });

    expect(result).toEqual({ total: 2, expired: 1, removed: 0, dryRun: true });
    expect((await secrets.listRawAll()).map((secret) => secret.id)).toContain(oldId);
    expect(await audit.list({ scope: 'vault' })).toHaveLength(0);
  });

  it('ссылка из config.envSecrets реестра MCP защищает запись', async () => {
    const { secrets, oldId } = await seed();

    const result = await pruneAutoCapturedSecrets({
      secrets,
      mcpRegistry: registry([
        { name: 'gitea', config: { type: 'stdio', envSecrets: { TOKEN: { secretId: oldId } } } },
      ]),
      ttlDays: 30,
    });

    expect(result.removed).toBe(0);
    expect(result.expired).toBe(0);
    expect((await secrets.listRawAll()).map((secret) => secret.id)).toContain(oldId);
  });

  it('ссылка из auth.kind=secret реестра MCP защищает запись', async () => {
    const { secrets, oldId } = await seed();

    const result = await pruneAutoCapturedSecrets({
      secrets,
      mcpRegistry: registry([
        {
          name: 'corp-http',
          config: { type: 'http', url: 'https://example.test', auth: { kind: 'secret', secretId: oldId } },
        },
      ]),
      ttlDays: 30,
    });

    expect(result.removed).toBe(0);
    expect((await secrets.listRawAll()).map((secret) => secret.id)).toContain(oldId);
  });

  it('lastUsedAt продлевает жизнь записи (использование важнее создания)', async () => {
    const { secrets, oldId } = await seed();
    await secrets.touch({ scope: 'instance', projectId: null }, oldId);

    const result = await pruneAutoCapturedSecrets({ secrets, mcpRegistry: registry(), ttlDays: 30 });

    expect(result.expired).toBe(0);
    expect(result.removed).toBe(0);
    expect((await secrets.listRawAll()).map((secret) => secret.id)).toContain(oldId);
  });

  it('ttlDays: 0 — чистка выключена владельцем (no-op, expired=0)', async () => {
    const { secrets, oldId } = await seed();

    const result = await pruneAutoCapturedSecrets({ secrets, mcpRegistry: registry(), ttlDays: 0 });

    expect(result).toEqual({ total: 2, expired: 0, removed: 0, dryRun: false });
    expect((await secrets.listRawAll()).map((secret) => secret.id)).toContain(oldId);
    expect(DEFAULT_VAULT_AUTO_CAPTURE_TTL_DAYS).toBe(30);
  });

  it('проектная авто-запись удаляется в своём скоупе (адрес порта из метаданных)', async () => {
    const secrets = new MemoryVaultSecretRepository();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const project = await secrets.create({
      name: 'auto-proj',
      scope: 'project',
      projectId: 'prj_1',
      kind: 'token',
      value: 'v4-secret-value',
      createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
    });
    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));

    const result = await pruneAutoCapturedSecrets({ secrets, mcpRegistry: registry(), ttlDays: 30 });

    expect(result).toEqual({ total: 1, expired: 1, removed: 1, dryRun: false });
    expect(await secrets.list({ scope: 'project', projectId: 'prj_1' })).toHaveLength(0);
    expect(project.id).toBeTruthy();
  });

  it('человеческий секрет любого возраста не удаляется (TTL — только для авто)', async () => {
    const secrets = new MemoryVaultSecretRepository();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2020-01-01T00:00:00.000Z'));
    const human = await secrets.create({
      name: 'manual',
      scope: 'instance',
      kind: 'token',
      value: 'v5-secret-value',
      createdBy: 'local',
    });
    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));

    const result = await pruneAutoCapturedSecrets({ secrets, mcpRegistry: registry(), ttlDays: 30 });

    expect(result).toEqual({ total: 0, expired: 0, removed: 0, dryRun: false });
    expect((await secrets.listRawAll()).map((secret) => secret.id)).toContain(human.id);
  });

  it('без порта журнала удаление идёт без записи и не падает', async () => {
    const { secrets, oldId } = await seed();

    const result = await pruneAutoCapturedSecrets({ secrets, mcpRegistry: registry(), ttlDays: 30 });

    expect(result.removed).toBe(1);
    expect((await secrets.listRawAll()).map((secret) => secret.id)).not.toContain(oldId);
  });

  it('сбой удаления одной записи — warn и продолжение (счётчик removed честный)', async () => {
    const { secrets, audit } = await seed();
    const warn: string[] = [];
    // Две просроченные авто-записи: первая не удаляется, вторая — удаляется.
    vi.setSystemTime(new Date('2026-01-02T00:00:00.000Z'));
    await secrets.create({
      name: 'auto-old-2',
      scope: 'instance',
      kind: 'token',
      value: 'v6-secret-value',
      createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
    });
    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));
    const remove = secrets.remove.bind(secrets);
    let calls = 0;
    vi.spyOn(secrets, 'remove').mockImplementation(async (ref, id) => {
      calls += 1;
      if (calls === 1) throw new Error('временный сбой хранилища');
      return remove(ref, id);
    });

    const result = await pruneAutoCapturedSecrets({
      secrets,
      mcpRegistry: registry(),
      audit,
      ttlDays: 30,
      onWarn: (message) => warn.push(message),
    });

    expect(result.expired).toBe(2);
    expect(result.removed).toBe(1);
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain('не удалось удалить');
    // Значения в предупреждении нет — только имя записи и класс ошибки.
    expect(warn[0]).not.toContain('v1-secret-value');
    expect(await audit.list({ scope: 'vault' })).toHaveLength(1);
  });

  it('нечитаемое хранилище — ошибка пробрасывается (не ложный «ok»)', async () => {
    const { secrets } = await seed();
    vi.spyOn(secrets, 'listRawAll').mockRejectedValue(new Error('нет соединения с БД'));

    await expect(
      pruneAutoCapturedSecrets({ secrets, mcpRegistry: registry(), ttlDays: 30 }),
    ).rejects.toThrow('нет соединения с БД');
  });

  it('ссылка из сессии (obfuscationRefs) защищает запись, без ссылки — удаляется', async () => {
    // Индекс считает вызывающий (`collectSessionSecretRefs` по метаданным
    // сессий); здесь он передаётся готовым `Set`-ом — иначе функция тянула бы
    // зависимость от слоя сессий.
    const { secrets, audit, oldId } = await seed();
    // Вторая просроченная авто-запись — на неё никто не ссылается.
    vi.setSystemTime(new Date('2026-01-02T00:00:00.000Z'));
    const orphan = await secrets.create({
      name: 'auto-orphan',
      scope: 'instance',
      kind: 'token',
      value: 'v9-secret-value',
      createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
    });
    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));

    const sessionRefs = await collectSessionSecretRefs({
      listSessions: async () => [
        {
          obfuscationRefs: {
            '⟦SYNTH_SECRET_1⟧': { scope: 'instance', projectId: null, secretId: oldId },
          },
        },
      ],
    });

    const result = await pruneAutoCapturedSecrets({
      secrets,
      mcpRegistry: registry(),
      audit,
      ttlDays: 30,
      sessionRefs,
    });

    // Просрочены обе (`auto-old`, `auto-orphan`), но ссылка из сессии держит одну.
    expect(result.expired).toBe(1);
    expect(result.removed).toBe(1);
    const left = (await secrets.listRawAll()).map((secret) => secret.id);
    expect(left).toContain(oldId);
    expect(left).not.toContain(orphan.id);
    // В журнал попадает только реально удалённая запись (без значений).
    const journal = await audit.list({ scope: 'vault' });
    expect(journal).toHaveLength(1);
    expect(journal[0]?.before).toMatchObject({ id: orphan.id });
    expect(JSON.stringify(journal)).not.toContain('v1-secret-value');
  });

  it('без `sessionRefs` ссылки сессий не проверяются (вызывающий не дал индекс)', async () => {
    const { secrets, oldId } = await seed();

    const result = await pruneAutoCapturedSecrets({ secrets, mcpRegistry: registry(), ttlDays: 30 });

    expect(result.removed).toBe(1);
    expect((await secrets.listRawAll()).map((secret) => secret.id)).not.toContain(oldId);
  });

  it('граница TTL: запись чуть моложе срока остаётся, чуть старше — удаляется', async () => {
    const secrets = new MemoryVaultSecretRepository();
    vi.useFakeTimers();
    // «Сейчас» — 2026-03-01; високосного февраля в 2026 нет (28 суток).
    vi.setSystemTime(new Date('2026-01-31T00:00:00.000Z')); // 29 суток до «сейчас»
    const younger = await secrets.create({
      name: 'auto-younger',
      scope: 'instance',
      kind: 'token',
      value: 'v7-secret-value',
      createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
    });
    vi.setSystemTime(new Date('2026-01-29T00:00:00.000Z')); // 31 сутки до «сейчас»
    await secrets.create({
      name: 'auto-older',
      scope: 'instance',
      kind: 'token',
      value: 'v8-secret-value',
      createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
    });
    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));

    const result = await pruneAutoCapturedSecrets({ secrets, mcpRegistry: registry(), ttlDays: 30 });

    expect(result.total).toBe(2);
    expect(result.expired).toBe(1);
    expect((await secrets.listRawAll()).map((secret) => secret.id)).toEqual([younger.id]);
  });
});
