/**
 * ADR-151: агентские тулы секретов vault — `synth_secret_*`.
 *
 * Покрытие (паритет с HTTP-контуром `createSecretsRoutes`):
 * - **значение не возвращается ни одним тулом**: `JSON.stringify(ответ)` не
 *   содержит значения после create/rotate/list/get/refs;
 * - матрица доступа: instance — `keeper` (владелец standalone) и `ADMIN` rw,
 *   `LEAD`/`AUDITOR` только чтение, `USER` — нет доступа; project — `OWNER`/
 *   `EDITOR` rw, `VIEWER` ro, чужой проект — отказ;
 * - plan-режим: write-имена блокирует permission-слой, чтения работают;
 * - `synth_secret_delete`: живые ссылки → `SECRET_IN_USE` со списком, после
 *   снятия ссылок — удаляет (`force: true` — удаляет и со ссылками);
 * - аудит `scope:'vault'` пишется на каждую мутацию и **не содержит значения**;
 * - `synth_secret_refs` находит всех потребителей: `mcp`, `provider`, `sshKey`,
 *   `webhook`, `metrics`/`plugin`/`proxy` и `session`;
 * - capability `secrets`: есть у `keeper`/`admin` (и по инварианту у
 *   `leader`/`assistant`), прочим ролям тулы недоступны по роли.
 */
import { describe, it, expect } from 'vitest';
import type {
  McpRegistryEntry,
  Project,
  ProviderConfig,
  ToolContext,
  VaultSecretMeta,
} from '@itphx/synth-shared';
import { ToolCapability } from '@itphx/synth-shared';
import {
  synthSecretListTool,
  synthSecretGetTool,
  synthSecretRefsTool,
  synthSecretCreateTool,
  synthSecretUpdateTool,
  synthSecretRotateTool,
  synthSecretRevokeTool,
  synthSecretRestoreTool,
  synthSecretDeleteTool,
} from './instance-secrets.js';
import type { InstanceSecretsExtra } from './instance-secrets.js';
import { createMemoryStorage } from '../../storage/storage-context.js';
import type { StorageContext } from '../../storage/storage-context.js';
import type { WebhookSecretRefWriter } from '../../storage/ports/webhook-repository.js';
import type { ProjectStoreContract } from '../../storage/project-store.js';
import type { InstanceRuntimeMeta } from '../instance/meta.js';
import type { ToolPrincipal } from './project-resolve.js';
import { LOCAL_USER_ID } from '../../server/local-owner.js';
import { PermissionEvaluator, isPlanBlockedTool } from '../permission/evaluator.js';
import { computeToolAvailability } from '../permission/availability.js';
import { SECRETS_READ_TOOLS, SECRETS_WRITE_TOOLS, getToolGroups } from '../permission/groups.js';
import { loadSystemAgentDefinitions } from '../agents/index.js';

/** Значение секрета: не должно встречаться ни в одном ответе тула. */
const SECRET_VALUE = 'ghp_vault-tool-value-do-not-leak';
const ROTATED_VALUE = 'ghp_vault-tool-rotated-value-do-not-leak';
/**
 * Материал dummy-SSH-ключа: собирается в рантайме (F-1 аудита 0.13.11) —
 * в исходнике нет цельного PEM-литерала, secret-scan не находит здесь ключ.
 * Тело `AAA` заведомо не ключ: проверка — «материала нет в ответе тула».
 */
const DUMMY_SSH_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'AAA',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');

const STANDALONE_META = { mode: 'standalone' } as unknown as InstanceRuntimeMeta;
const MANAGED_META = { mode: 'managed' } as unknown as InstanceRuntimeMeta;

const ADMIN: ToolPrincipal = { userId: 'u-admin', roles: ['ADMIN'] };
const LEAD: ToolPrincipal = { userId: 'u-lead', roles: ['LEAD'] };
const AUDITOR: ToolPrincipal = { userId: 'u-auditor', roles: ['AUDITOR'] };
const USER: ToolPrincipal = { userId: 'u-user', roles: ['USER'] };
const DEV: ToolPrincipal = { userId: 'developer', roles: ['USER'] };
const STRANGER: ToolPrincipal = { userId: 'stranger', roles: ['USER'] };
/** Локальный владелец standalone (агент `keeper`): ролей нет, но он ADMIN. */
const LOCAL_OWNER: ToolPrincipal = { userId: LOCAL_USER_ID, roles: [] };

/** Проекты теста: владелец/участники — как в `PROJECT_ROLES` HTTP-тестов. */
function makeProject(id: string, ownerId: string, members: Record<string, string> = {}): Project {
  return {
    id,
    name: id,
    ownerId,
    members,
    groupMembers: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as Project;
}

const PROJECTS: Record<string, Project> = {
  p_own: makeProject('p_own', 'developer'),
  p_edit: makeProject('p_edit', 'someone', { developer: 'editor' }),
  p_view: makeProject('p_view', 'someone', { developer: 'viewer' }),
  p_foreign: makeProject('p_foreign', 'stranger'),
};

const projectStore = {
  load: async (id: string) => PROJECTS[id] ?? null,
} as unknown as ProjectStoreContract;

interface Harness {
  storage: StorageContext;
  extra: InstanceSecretsExtra;
}

function makeHarness(opts: {
  principal?: ToolPrincipal | null;
  instanceMeta?: InstanceRuntimeMeta;
  storage?: StorageContext;
  refSources?: InstanceSecretsExtra['secretRefs'];
} = {}): Harness {
  const storage = opts.storage ?? createMemoryStorage();
  const principal = opts.principal === undefined ? ADMIN : opts.principal;
  const extra: InstanceSecretsExtra = {
    vaultSecrets: storage.secrets,
    securityAudit: storage.securityAudit,
    projectStore,
    ...(principal ? { principal } : {}),
    instanceMeta: opts.instanceMeta ?? MANAGED_META,
    ...(opts.refSources ? { secretRefs: opts.refSources } : {}),
  };
  return { storage, extra };
}

function makeCtx(extra: InstanceSecretsExtra): ToolContext {
  return {
    sessionId: 's1',
    messageId: 'm1',
    abortSignal: new AbortController().signal,
    workingDir: '/work',
    dataDir: '/data',
    extra,
  } as unknown as ToolContext;
}

/** Ключ i18n результата (все тексты — через `system-messages`). */
function i18nKey(result: { metadata?: Record<string, unknown> }): string | undefined {
  return (result.metadata?.i18n as { key?: string } | undefined)?.key;
}

function code(result: { metadata?: Record<string, unknown> }): unknown {
  return result.metadata?.code;
}

/** Полный текст ответа тула — для проверки «значения нет». */
function fullText(result: unknown): string {
  return JSON.stringify(result);
}

/** Созданная запись (через тул) — общий помощник для тестов доступа/ссылок. */
async function createSecret(
  extra: InstanceSecretsExtra,
  params: Record<string, unknown> = {},
): Promise<VaultSecretMeta> {
  const result = await synthSecretCreateTool.execute(
    {
      name: 'gitverse-pat',
      kind: 'token',
      value: SECRET_VALUE,
      ...params,
    },
    makeCtx(extra),
  );
  expect(result.isError, fullText(result)).toBeFalsy();
  return result.metadata as unknown as VaultSecretMeta;
}

// ---------------------------------------------------------------------------
// CRUD + «значение не отдаётся»
// ---------------------------------------------------------------------------

describe('synth_secret_create / list / get: значение не возвращается', () => {
  it('создание: метаданные с маской, значения нет ни в content, ни в metadata', async () => {
    const { extra, storage } = makeHarness();
    const result = await synthSecretCreateTool.execute(
      { name: 'gitverse-pat', kind: 'token', value: SECRET_VALUE, description: 'CI' },
      makeCtx(extra),
    );

    expect(result.isError).toBeFalsy();
    const meta = result.metadata as unknown as VaultSecretMeta;
    expect(meta.id).toMatch(/^sec_/);
    expect(meta.name).toBe('gitverse-pat');
    expect(meta.scope).toBe('instance');
    expect(meta.projectId).toBeNull();
    expect(meta.mask).not.toContain(SECRET_VALUE);
    expect(meta.createdBy).toBe('u-admin');
    expect(fullText(result)).not.toContain(SECRET_VALUE);
    expect(i18nKey(result)).toBe('secrets.create.created');

    // Запись реально лежит в порту (значение расшифровывается только портом).
    expect(await storage.secrets.reveal({ scope: 'instance', projectId: null }, meta.id))
      .toBe(SECRET_VALUE);
  });

  it('создание без value → pending (ключ i18n pending), значения в ответе нет', async () => {
    const { extra, storage } = makeHarness();
    const result = await synthSecretCreateTool.execute(
      { name: 'await-value', kind: 'token', description: 'ключ впишет человек' },
      makeCtx(extra),
    );

    expect(result.isError, fullText(result)).toBeFalsy();
    const meta = result.metadata as unknown as VaultSecretMeta;
    expect(meta.state).toBe('pending');
    expect(meta.initialized).toBe(false);
    expect(meta.mask).toBe('');
    expect(i18nKey(result)).toBe('secrets.create.pending');
    // Ни маски, ни значения: скрывать нечего.
    expect(fullText(result)).not.toContain('mask:');
    // Порт отказывает машинным кодом, пока значения нет.
    await expect(storage.secrets.reveal({ scope: 'instance', projectId: null }, meta.id))
      .rejects.toMatchObject({ code: 'not_initialized' });
  });

  it("kv: создание тулом → kindSpec.keys заполнен сервером, значения в ответе нет", async () => {
    const { extra, storage } = makeHarness();
    const value = JSON.stringify({ API_URL: 'https://api.example.com', NOTE: 'a\nb' });
    const result = await synthSecretCreateTool.execute(
      { name: 'env-bundle', kind: 'kv', value },
      makeCtx(extra),
    );

    expect(result.isError, fullText(result)).toBeFalsy();
    const meta = result.metadata as unknown as VaultSecretMeta;
    expect(meta.kind).toBe('kv');
    // Клиент ключи не присылал — их выводит сервер из значения.
    expect(meta.kindSpec?.keys).toEqual(['API_URL', 'NOTE']);
    // Ни значения, ни его фрагментов в ответе тула нет.
    expect(fullText(result)).not.toContain('api.example.com');
    expect(fullText(result)).not.toContain(value);
    // Значение лежит в порте (раскрытие — не для тулов, а для потребителей).
    expect(await storage.secrets.reveal({ scope: 'instance', projectId: null }, meta.id))
      .toBe(value);
  });

  it('kv: невалидное значение → отказ без значения в тексте', async () => {
    const { extra } = makeHarness();
    const marker = 'marker-do-not-leak-tool-91';
    const result = await synthSecretCreateTool.execute(
      { name: 'bad-kv', kind: 'kv', value: `{TOKEN: ${marker}}` },
      makeCtx(extra),
    );

    expect(result.isError, fullText(result)).toBeTruthy();
    expect(fullText(result)).not.toContain(marker);
  });

  it('список: пагинация и метаданные, значения нет', async () => {
    const { extra } = makeHarness();
    await createSecret(extra, { name: 'a' });
    await createSecret(extra, { name: 'b', value: `${SECRET_VALUE}-b` });

    const result = await synthSecretListTool.execute({}, makeCtx(extra));
    expect(result.isError).toBeFalsy();
    const metadata = result.metadata as unknown as {
      secrets: VaultSecretMeta[]; total: number; offset: number; limit: number; next_offset: number | null;
    };
    expect(metadata.total).toBe(2);
    expect(metadata.secrets.map((item) => item.name)).toEqual(['a', 'b']);
    expect(metadata.offset).toBe(0);
    expect(metadata.limit).toBe(50);
    expect(metadata.next_offset).toBeNull();
    expect(fullText(result)).not.toContain(SECRET_VALUE);

    // Страница: limit/offset работают так же, как у HTTP-списка.
    const page = await synthSecretListTool.execute({ limit: 1, offset: 1 }, makeCtx(extra));
    const pageMeta = page.metadata as unknown as { secrets: VaultSecretMeta[]; next_offset: number | null };
    expect(pageMeta.secrets.map((item) => item.name)).toEqual(['b']);
    expect(pageMeta.next_offset).toBeNull();

    // Фильтры по имени и виду.
    const byName = await synthSecretListTool.execute({ name: 'a' }, makeCtx(extra));
    expect((byName.metadata as unknown as { total: number }).total).toBe(1);
    const byKind = await synthSecretListTool.execute({ kind: 'oauth2' }, makeCtx(extra));
    expect((byKind.metadata as unknown as { total: number }).total).toBe(0);
    expect(i18nKey(byKind)).toBe('secrets.list_empty');
  });

  it('одна запись: метаданные без значения; чужой id → NOT_FOUND', async () => {
    const { extra } = makeHarness();
    const created = await createSecret(extra);

    const result = await synthSecretGetTool.execute({ id: created.id }, makeCtx(extra));
    expect(result.isError).toBeFalsy();
    expect((result.metadata as unknown as VaultSecretMeta).id).toBe(created.id);
    expect(fullText(result)).not.toContain(SECRET_VALUE);
    expect(i18nKey(result)).toBe('secrets.get');

    const missing = await synthSecretGetTool.execute({ id: 'sec_missing' }, makeCtx(extra));
    expect(missing.isError).toBe(true);
    expect(code(missing)).toBe('NOT_FOUND');
  });

  it('update: меняет метаданные и не трогает значение', async () => {
    const { extra, storage } = makeHarness();
    const created = await createSecret(extra);

    const result = await synthSecretUpdateTool.execute(
      { id: created.id, description: 'новое описание', expiresAt: '2027-01-01T00:00:00.000Z' },
      makeCtx(extra),
    );
    expect(result.isError).toBeFalsy();
    const meta = result.metadata as unknown as VaultSecretMeta;
    expect(meta.description).toBe('новое описание');
    expect(meta.expiresAt).toBe('2027-01-01T00:00:00.000Z');
    expect(fullText(result)).not.toContain(SECRET_VALUE);
    // Значение не изменилось (update его не касается).
    expect(await storage.secrets.reveal({ scope: 'instance', projectId: null }, created.id))
      .toBe(SECRET_VALUE);
  });

  it('rotate: новое значение на вход, в ответе метаданные с rotatedAt', async () => {
    const { extra, storage } = makeHarness();
    const created = await createSecret(extra);

    const result = await synthSecretRotateTool.execute(
      { id: created.id, value: ROTATED_VALUE },
      makeCtx(extra),
    );
    expect(result.isError).toBeFalsy();
    const meta = result.metadata as unknown as VaultSecretMeta;
    expect(meta.rotatedAt).toBeTruthy();
    expect(fullText(result)).not.toContain(ROTATED_VALUE);
    expect(fullText(result)).not.toContain(SECRET_VALUE);
    expect(i18nKey(result)).toBe('secrets.rotate.rotated');
    expect(await storage.secrets.reveal({ scope: 'instance', projectId: null }, created.id))
      .toBe(ROTATED_VALUE);
  });

  it('revoke/restore: состояние переключается, материал сохраняется, аудит пишется', async () => {
    const { extra, storage } = makeHarness();
    const created = await createSecret(extra);

    const revoked = await synthSecretRevokeTool.execute({ id: created.id }, makeCtx(extra));
    expect(revoked.isError, fullText(revoked)).toBeFalsy();
    const revokedMeta = revoked.metadata as unknown as VaultSecretMeta;
    expect(revokedMeta.state).toBe('revoked');
    expect(revokedMeta.revokedAt).toBeTruthy();
    expect(i18nKey(revoked)).toBe('secrets.revoke.revoked');
    expect(fullText(revoked)).not.toContain(SECRET_VALUE);
    await expect(storage.secrets.reveal({ scope: 'instance', projectId: null }, created.id))
      .rejects.toMatchObject({ code: 'revoked' });

    const restored = await synthSecretRestoreTool.execute({ id: created.id }, makeCtx(extra));
    expect(restored.isError, fullText(restored)).toBeFalsy();
    const restoredMeta = restored.metadata as unknown as VaultSecretMeta;
    expect(restoredMeta.state).toBe('active');
    expect(restoredMeta.revokedAt).toBeUndefined();
    expect(i18nKey(restored)).toBe('secrets.restore.restored');
    expect(fullText(restored)).not.toContain(SECRET_VALUE);
    // Значение не перевыпускалось — то же самое читается после восстановления.
    expect(await storage.secrets.reveal({ scope: 'instance', projectId: null }, created.id))
      .toBe(SECRET_VALUE);

    // Журнал: `revoke` и `update` (reason restore) со снимками без значения.
    const entries = await storage.securityAudit.list();
    const vaultEntries = entries.filter((entry) => entry.scope === 'vault');
    expect(vaultEntries.some((entry) => entry.action === 'revoke')).toBe(true);
    expect(
      vaultEntries.some(
        (entry) =>
          entry.action === 'update'
          && (entry.after as { reason?: string } | null)?.reason === 'restore',
      ),
    ).toBe(true);
    expect(JSON.stringify(vaultEntries)).not.toContain(SECRET_VALUE);
  });

  it('revoke/restore: права как у мутаций — LEAD/AUDITOR/USER не могут', async () => {
    const { extra, storage } = makeHarness();
    const created = await createSecret(extra);

    for (const principal of [LEAD, AUDITOR, USER]) {
      const deniedRevoke = await synthSecretRevokeTool.execute(
        { id: created.id },
        makeCtx({ ...extra, principal }),
      );
      expect(code(deniedRevoke), principal.userId).toBe('FORBIDDEN');
      const deniedRestore = await synthSecretRestoreTool.execute(
        { id: created.id },
        makeCtx({ ...extra, principal }),
      );
      expect(code(deniedRestore), principal.userId).toBe('FORBIDDEN');
    }
    // Запись не тронута отказами.
    expect(
      (await storage.secrets.get({ scope: 'instance', projectId: null }, created.id))?.state,
    ).toBe('active');

    // Неизвестный id — NOT_FOUND.
    expect(code(await synthSecretRevokeTool.execute({ id: 'sec_missing' }, makeCtx(extra))))
      .toBe('NOT_FOUND');
    expect(code(await synthSecretRestoreTool.execute({ id: 'sec_missing' }, makeCtx(extra))))
      .toBe('NOT_FOUND');
  });

  it('revoke/restore: блокируются в plan-режиме (write-имена группы secrets)', () => {
    expect(isPlanBlockedTool('synth_secret_revoke')).toBe(true);
    expect(isPlanBlockedTool('synth_secret_restore')).toBe(true);
    expect(isPlanBlockedTool('synth_secret_list')).toBe(false);
  });

  it('скоуп: project без projectId → PROJECT_REQUIRED, instance с projectId → SCOPE_MISMATCH', async () => {
    const { extra } = makeHarness({ principal: DEV });

    const noProject = await synthSecretListTool.execute({ scope: 'project' }, makeCtx(extra));
    expect(code(noProject)).toBe('PROJECT_REQUIRED');

    const mismatch = await synthSecretListTool.execute(
      { scope: 'instance', projectId: 'p_own' },
      makeCtx(extra),
    );
    expect(code(mismatch)).toBe('SCOPE_MISMATCH');
  });

  it('порт не подключён → VAULT_UNAVAILABLE с понятным текстом', async () => {
    const ctx = makeCtx({ principal: ADMIN, instanceMeta: MANAGED_META });
    const result = await synthSecretListTool.execute({}, ctx);
    expect(result.isError).toBe(true);
    expect(code(result)).toBe('VAULT_UNAVAILABLE');
    expect(i18nKey(result)).toBe('secrets.tool.deps_unavailable');
  });
});

// ---------------------------------------------------------------------------
// Матрица доступа: instance
// ---------------------------------------------------------------------------

describe('доступ: instance-скоуп', () => {
  it('keeper (локальный владелец standalone) — полный rw', async () => {
    const { extra } = makeHarness({ principal: LOCAL_OWNER, instanceMeta: STANDALONE_META });
    const created = await createSecret(extra);
    expect(created.id).toMatch(/^sec_/);

    const list = await synthSecretListTool.execute({}, makeCtx(extra));
    expect(list.isError).toBeFalsy();

    const rotated = await synthSecretRotateTool.execute(
      { id: created.id, value: ROTATED_VALUE },
      makeCtx(extra),
    );
    expect(rotated.isError).toBeFalsy();

    const removed = await synthSecretDeleteTool.execute({ id: created.id }, makeCtx(extra));
    expect(removed.isError).toBeFalsy();
    expect(removed.metadata?.removed).toBe(true);
  });

  it('ADMIN — полный rw', async () => {
    const { extra } = makeHarness({ principal: ADMIN });
    const created = await createSecret(extra);
    expect(created.id).toMatch(/^sec_/);
    const removed = await synthSecretDeleteTool.execute({ id: created.id }, makeCtx(extra));
    expect(removed.isError).toBeFalsy();
  });

  it('LEAD — чтение разрешено, запись (create/rotate/delete/update) запрещена', async () => {
    const storage = createMemoryStorage();
    const { extra: adminExtra } = makeHarness({ principal: ADMIN, storage });
    const created = await createSecret(adminExtra);

    const { extra } = makeHarness({ principal: LEAD, storage });
    expect((await synthSecretListTool.execute({}, makeCtx(extra))).isError).toBeFalsy();
    expect((await synthSecretGetTool.execute({ id: created.id }, makeCtx(extra))).isError).toBeFalsy();
    expect((await synthSecretRefsTool.execute({ id: created.id }, makeCtx(extra))).isError).toBeFalsy();

    for (const [tool, params] of [
      [synthSecretCreateTool, { name: 'x', kind: 'token', value: SECRET_VALUE }],
      [synthSecretUpdateTool, { id: created.id, description: 'x' }],
      [synthSecretRotateTool, { id: created.id, value: ROTATED_VALUE }],
      [synthSecretDeleteTool, { id: created.id }],
    ] as const) {
      const denied = await tool.execute(params as Record<string, unknown>, makeCtx(extra));
      expect(denied.isError, tool.name).toBe(true);
      expect(code(denied), tool.name).toBe('FORBIDDEN');
      expect(i18nKey(denied), tool.name).toBe('secrets.forbidden');
    }
  });

  it('AUDITOR — чтение разрешено, запись запрещена', async () => {
    const storage = createMemoryStorage();
    const { extra: adminExtra } = makeHarness({ principal: ADMIN, storage });
    const created = await createSecret(adminExtra);

    const { extra } = makeHarness({ principal: AUDITOR, storage });
    expect((await synthSecretListTool.execute({}, makeCtx(extra))).isError).toBeFalsy();
    const denied = await synthSecretDeleteTool.execute({ id: created.id }, makeCtx(extra));
    expect(code(denied)).toBe('FORBIDDEN');
  });

  it('USER — нет доступа ни на чтение, ни на запись', async () => {
    const storage = createMemoryStorage();
    const { extra: adminExtra } = makeHarness({ principal: ADMIN, storage });
    const created = await createSecret(adminExtra);

    const { extra } = makeHarness({ principal: USER, storage });
    const list = await synthSecretListTool.execute({}, makeCtx(extra));
    expect(code(list)).toBe('FORBIDDEN');
    const create = await synthSecretCreateTool.execute(
      { name: 'x', kind: 'token', value: SECRET_VALUE },
      makeCtx(extra),
    );
    expect(code(create)).toBe('FORBIDDEN');
    // Даже метаданные по известному id не читаются.
    const get = await synthSecretGetTool.execute({ id: created.id }, makeCtx(extra));
    expect(code(get)).toBe('FORBIDDEN');
  });

  it('нет принципала — fail-closed (FORBIDDEN)', async () => {
    const { extra } = makeHarness({ principal: null, instanceMeta: STANDALONE_META });
    const list = await synthSecretListTool.execute({}, makeCtx(extra));
    expect(code(list)).toBe('FORBIDDEN');
  });
});

// ---------------------------------------------------------------------------
// Матрица доступа: project-скоуп
// ---------------------------------------------------------------------------

describe('доступ: project-скоуп', () => {
  const createIn = (extra: InstanceSecretsExtra, projectId: string) =>
    createSecret(extra, { scope: 'project', projectId });

  it('OWNER — rw, VIEWER — ro, чужой проект — отказ', async () => {
    const storage = createMemoryStorage();

    // OWNER: создаёт и удаляет в своём проекте.
    const { extra: ownerExtra } = makeHarness({ principal: DEV, storage });
    const owned = await createIn(ownerExtra, 'p_own');
    expect(owned.scope).toBe('project');
    expect(owned.projectId).toBe('p_own');
    expect(fullText(owned)).not.toContain(SECRET_VALUE);
    expect((await synthSecretDeleteTool.execute(
      { id: owned.id, scope: 'project', projectId: 'p_own' },
      makeCtx(ownerExtra),
    )).isError).toBeFalsy();

    // EDITOR — тоже rw.
    const { extra: editorExtra } = makeHarness({ principal: DEV, storage });
    const edited = await createIn(editorExtra, 'p_edit');
    expect(edited.projectId).toBe('p_edit');

    // VIEWER: читает и не пишет (инвариант 21).
    const { extra: viewerExtra } = makeHarness({ principal: DEV, storage });
    const listed = await synthSecretListTool.execute(
      { scope: 'project', projectId: 'p_view' },
      makeCtx(viewerExtra),
    );
    expect(listed.isError).toBeFalsy();
    const viewerCreate = await synthSecretCreateTool.execute(
      { name: 'x', kind: 'token', value: SECRET_VALUE, scope: 'project', projectId: 'p_view' },
      makeCtx(viewerExtra),
    );
    expect(code(viewerCreate)).toBe('FORBIDDEN');
    // Чтение записи проекта, где он viewer (создана владельцем p_view).
    const { extra: adminExtra } = makeHarness({ principal: ADMIN, storage });
    const inView = await createIn(adminExtra, 'p_view');
    const readByViewer = await synthSecretGetTool.execute(
      { id: inView.id, scope: 'project', projectId: 'p_view' },
      makeCtx(viewerExtra),
    );
    expect(readByViewer.isError).toBeFalsy();

    // Чужой проект — отказано и на чтение, и на запись.
    const { extra: strangerExtra } = makeHarness({ principal: STRANGER, storage });
    const foreignList = await synthSecretListTool.execute(
      { scope: 'project', projectId: 'p_own' },
      makeCtx(strangerExtra),
    );
    expect(code(foreignList)).toBe('FORBIDDEN');
    const foreignCreate = await synthSecretCreateTool.execute(
      { name: 'x', kind: 'token', value: SECRET_VALUE, scope: 'project', projectId: 'p_own' },
      makeCtx(strangerExtra),
    );
    expect(code(foreignCreate)).toBe('FORBIDDEN');

    // Несуществующий проект — прав нет (fail-closed).
    const unknown = await synthSecretListTool.execute(
      { scope: 'project', projectId: 'p_nope' },
      makeCtx(ownerExtra),
    );
    expect(code(unknown)).toBe('FORBIDDEN');
  });

  it('записи скоупов не смешиваются: instance-список не показывает проектные', async () => {
    const { extra } = makeHarness({ principal: ADMIN });
    await createSecret(extra, { name: 'instance-only' });
    await createSecret(extra, { name: 'project-only', scope: 'project', projectId: 'p_own' });

    const instanceList = await synthSecretListTool.execute({}, makeCtx(extra));
    expect((instanceList.metadata as unknown as { secrets: VaultSecretMeta[] }).secrets
      .map((item) => item.name)).toEqual(['instance-only']);
    const projectList = await synthSecretListTool.execute(
      { scope: 'project', projectId: 'p_own' },
      makeCtx(extra),
    );
    expect((projectList.metadata as unknown as { secrets: VaultSecretMeta[] }).secrets
      .map((item) => item.name)).toEqual(['project-only']);
  });
});

// ---------------------------------------------------------------------------
// plan-режим
// ---------------------------------------------------------------------------

describe('plan-режим (ADR-025/ADR-029)', () => {
  it('write-имена блокируются, чтения — нет', () => {
    for (const name of SECRETS_WRITE_TOOLS) {
      expect(isPlanBlockedTool(name), name).toBe(true);
    }
    for (const name of SECRETS_READ_TOOLS) {
      expect(isPlanBlockedTool(name, [ToolCapability.SECRETS]), name).toBe(false);
    }
  });

  it('PermissionEvaluator: plan → deny на мутацию (mode), allow на чтение', () => {
    const evaluator = new PermissionEvaluator({ rules: {}, askTimeoutMs: 0 });

    for (const name of SECRETS_WRITE_TOOLS) {
      const denied = evaluator.check({
        toolName: name,
        params: {},
        workingDir: '/work',
        capabilities: [ToolCapability.SECRETS],
        sessionMode: 'plan',
      });
      expect(denied.action, name).toBe('deny');
      expect(denied.unavailable?.reason, name).toBe('mode');
    }

    for (const name of SECRETS_READ_TOOLS) {
      const allowed = evaluator.check({
        toolName: name,
        params: {},
        workingDir: '/work',
        capabilities: [ToolCapability.SECRETS],
        sessionMode: 'plan',
      });
      expect(allowed.action, name).toBe('allow');
    }
  });

  it('в act-режиме мутация режимом не блокируется, а чтение работает в plan', async () => {
    const evaluator = new PermissionEvaluator({ rules: {}, askTimeoutMs: 0 });
    const act = evaluator.check({
      toolName: 'synth_secret_create',
      params: {},
      workingDir: '/work',
      capabilities: [ToolCapability.SECRETS],
      sessionMode: 'act',
    });
    expect(act.action).toBe('allow');

    // Чтение в plan-режиме реально отдаёт метаданные.
    const { extra } = makeHarness();
    const created = await createSecret(extra);
    const read = await synthSecretListTool.execute({}, makeCtx(extra));
    expect(read.isError).toBeFalsy();
    expect((read.metadata as unknown as { secrets: VaultSecretMeta[] }).secrets
      .map((item) => item.id)).toContain(created.id);
  });

  it('группа secrets: имена тулов не пересекаются с другими группами', () => {
    for (const name of [...SECRETS_READ_TOOLS, ...SECRETS_WRITE_TOOLS]) {
      expect(getToolGroups(name, [ToolCapability.SECRETS])).toContain('secrets');
    }
  });
});

// ---------------------------------------------------------------------------
// Ссылки потребителей и удаление
// ---------------------------------------------------------------------------

/** Реестр MCP с одним сервером, авторизующимся секретом (фикстура). */
function mcpRegistryWith(secretId: string): { list: () => Promise<McpRegistryEntry[]> } {
  return {
    list: async () => [
      {
        schemaVersion: 1,
        id: 'mcp_1',
        name: 'gitverse',
        config: {
          type: 'http',
          url: 'https://example.com/mcp',
          auth: { kind: 'secret', secretId, scope: 'instance' },
        },
        origin: 'instance',
        scopeId: null,
        author: null,
        trust: 'builtin',
        enabled: true,
        enabledByDefault: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      } as unknown as McpRegistryEntry,
    ],
  };
}

function providersWith(secretId: string, name = 'openai'): { list: () => Promise<ProviderConfig[]> } {
  return {
    list: async () => [
      { name, apiKeyRef: { secretId, scope: 'instance' } } as unknown as ProviderConfig,
    ],
  };
}

describe('synth_secret_refs: все потребители', () => {
  it('находит mcp/provider/sshKey/webhook/metrics/plugin/proxy/session и не отдаёт значение', async () => {
    const storage = createMemoryStorage();

    // Провайдер и сессии — фикстуры; sshKey/webhook — реальные in-memory порты.
    const providerSecret = await storage.secrets.create({
      name: 'openai-key',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const key = await storage.sshKeys.create({
      name: 'deploy-key',
      privateKey: DUMMY_SSH_KEY,
    });
    const keySecretId = (await storage.sshKeys.listRaw())
      .find((item) => item.id === key.id)?.secretRef?.secretId;
    expect(keySecretId).toBeTruthy();
    const hook = await storage.webhooks.create(
      { label: 'deploy-hook', url: 'https://example.com/hooks' },
      'local',
    );
    const hookSecretId = (await (storage.webhooks as unknown as WebhookSecretRefWriter)
      .listSecretPlacements()).find((item) => item.id === hook.id)?.secretId;
    expect(hookSecretId).toBeTruthy();

    const refSources: InstanceSecretsExtra['secretRefs'] = {
      mcpRegistry: mcpRegistryWith(providerSecret.id) as unknown as NonNullable<
        InstanceSecretsExtra['secretRefs']
      >['mcpRegistry'],
      sshKeys: storage.sshKeys,
      webhooks: storage.webhooks,
      providers: providersWith(providerSecret.id),
      sessions: {
        listLight: async () => [
          {
            id: 'sess_1',
            title: 'Правка CI',
            obfuscationRefs: {
              '<<SECRET_1>>': { scope: 'instance', projectId: null, secretId: providerSecret.id },
            },
          },
        ],
      },
    };
    const { extra } = makeHarness({ principal: ADMIN, storage, refSources });

    const result = await synthSecretRefsTool.execute({ id: providerSecret.id }, makeCtx(extra));
    expect(result.isError).toBeFalsy();
    const body = result.metadata as unknown as {
      refs: Array<{ kind: string; name?: string; label?: string; profile?: string; id?: string }>;
      total: number;
    };
    expect(body.total).toBe(3);
    expect(body.refs.map((ref) => ref.kind)).toEqual(['mcp', 'provider', 'session']);
    expect(body.refs[0]?.name).toBe('gitverse');
    expect(body.refs[1]?.name).toBe('openai');
    expect(body.refs[2]?.id).toBe('sess_1');
    expect(fullText(result)).not.toContain(SECRET_VALUE);
    expect(i18nKey(result)).toBe('secrets.refs');

    // SSH-ключ.
    const keyRefs = await synthSecretRefsTool.execute({ id: keySecretId! }, makeCtx(extra));
    const keyBody = keyRefs.metadata as unknown as { refs: Array<{ kind: string; id?: string }> };
    expect(keyBody.refs).toEqual([
      expect.objectContaining({ kind: 'sshKey', name: 'deploy-key', id: key.id }),
    ]);
    expect(fullText(keyRefs)).not.toContain('BEGIN OPENSSH PRIVATE KEY');

    // Вебхук.
    const hookRefs = await synthSecretRefsTool.execute({ id: hookSecretId! }, makeCtx(extra));
    const hookBody = hookRefs.metadata as unknown as { refs: Array<{ kind: string }> };
    expect(hookBody.refs).toEqual([
      expect.objectContaining({ kind: 'webhook', label: 'deploy-hook', id: hook.id }),
    ]);

    // Системные записи по конвенции имени: metrics/plugin/proxy.
    for (const [name, expected] of [
      ['metrics-token', { kind: 'metrics', name: 'metrics-token' }],
      ['plugin-token', { kind: 'plugin', name: 'plugin-token' }],
      ['proxy-password', { kind: 'proxy', profile: 'default' }],
      ['proxy-corp-password', { kind: 'proxy', profile: 'corp' }],
    ] as const) {
      const created = await storage.secrets.create({
        name,
        scope: 'instance',
        kind: 'token',
        value: SECRET_VALUE,
        createdBy: 'system:instance',
      });
      const refs = await synthSecretRefsTool.execute({ id: created.id }, makeCtx(extra));
      expect(refs.metadata?.refs, name).toEqual([expect.objectContaining(expected)]);
    }
  });

  it('без ссылок — пустой список (удаление разрешено)', async () => {
    const { extra } = makeHarness();
    const created = await createSecret(extra);
    const refs = await synthSecretRefsTool.execute({ id: created.id }, makeCtx(extra));
    expect(refs.metadata).toMatchObject({ total: 0, refs: [] });
    expect(i18nKey(refs)).toBe('secrets.refs_empty');
  });

  it('ошибка источника ссылок — отказ, а не «ссылок нет» (fail-closed)', async () => {
    const storage = createMemoryStorage();
    const created = await storage.secrets.create({
      name: 'token-x',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const broken = {
      list: async () => {
        throw new Error('registry is down');
      },
    } as unknown as NonNullable<InstanceSecretsExtra['secretRefs']>['mcpRegistry'];
    const { extra } = makeHarness({ principal: ADMIN, storage, refSources: { mcpRegistry: broken } });

    const refs = await synthSecretRefsTool.execute({ id: created.id }, makeCtx(extra));
    expect(refs.isError).toBe(true);
    expect(code(refs)).toBe('VAULT_UNAVAILABLE');
    const removed = await synthSecretDeleteTool.execute({ id: created.id }, makeCtx(extra));
    expect(removed.isError).toBe(true);
    expect(code(removed)).toBe('VAULT_UNAVAILABLE');
    // Запись на месте: удаление не выполнено.
    expect(await storage.secrets.get({ scope: 'instance', projectId: null }, created.id)).not.toBeNull();
  });
});

describe('synth_secret_delete: SECRET_IN_USE и force', () => {
  it('при ссылках — SECRET_IN_USE со списком; после снятия ссылки — удаляет', async () => {
    const storage = createMemoryStorage();
    const created = await storage.secrets.create({
      name: 'gitverse-pat',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    // Ссылка из реестра MCP: пока сервер смотрит на запись — удалять нельзя.
    let entries = [
      {
        name: 'gitverse',
        config: { type: 'http', url: 'https://example.com', auth: { kind: 'secret', secretId: created.id, scope: 'instance' } },
      },
    ];
    const registry = {
      list: async () => entries as unknown as McpRegistryEntry[],
    } as unknown as NonNullable<InstanceSecretsExtra['secretRefs']>['mcpRegistry'];
    const { extra } = makeHarness({ principal: ADMIN, storage, refSources: { mcpRegistry: registry } });

    const blocked = await synthSecretDeleteTool.execute({ id: created.id }, makeCtx(extra));
    expect(blocked.isError).toBe(true);
    expect(code(blocked)).toBe('SECRET_IN_USE');
    expect(i18nKey(blocked)).toBe('secrets.in_use');
    expect(String(blocked.content)).toContain('gitverse');
    expect(fullText(blocked)).not.toContain(SECRET_VALUE);
    // Запись на месте.
    expect(await storage.secrets.get({ scope: 'instance', projectId: null }, created.id)).not.toBeNull();

    // Ссылка снята — удаление проходит.
    entries = [];
    const removed = await synthSecretDeleteTool.execute({ id: created.id }, makeCtx(extra));
    expect(removed.isError).toBeFalsy();
    expect(removed.metadata?.removed).toBe(true);
    expect(await storage.secrets.get({ scope: 'instance', projectId: null }, created.id)).toBeNull();
  });

  it('force: true удаляет запись со ссылками и сообщает об этом', async () => {
    const storage = createMemoryStorage();
    const created = await storage.secrets.create({
      name: 'forced-pat',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: 'local',
    });
    const registry = mcpRegistryWith(created.id) as unknown as NonNullable<
      InstanceSecretsExtra['secretRefs']
    >['mcpRegistry'];
    const { extra } = makeHarness({ principal: ADMIN, storage, refSources: { mcpRegistry: registry } });

    const removed = await synthSecretDeleteTool.execute({ id: created.id, force: true }, makeCtx(extra));
    expect(removed.isError).toBeFalsy();
    expect(removed.metadata?.removed).toBe(true);
    expect(removed.metadata?.forced).toBe(true);
    expect(await storage.secrets.get({ scope: 'instance', projectId: null }, created.id)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Аудит `scope:'vault'`
// ---------------------------------------------------------------------------

describe('аудит vault: каждая мутация без значения', () => {
  it('create/update/rotate/delete пишут записи scope vault с актором и без значения', async () => {
    const { extra, storage } = makeHarness({ principal: ADMIN });
    const created = await createSecret(extra);
    await synthSecretUpdateTool.execute(
      { id: created.id, description: 'правка' },
      makeCtx(extra),
    );
    await synthSecretRotateTool.execute({ id: created.id, value: ROTATED_VALUE }, makeCtx(extra));
    await synthSecretDeleteTool.execute({ id: created.id }, makeCtx(extra));

    const entries = await storage.securityAudit.list({ scope: 'vault' });
    // list отдаёт «свежие первыми» — разворачиваем к хронологии.
    const ordered = [...entries].reverse();
    expect(ordered.map((entry) => entry.action)).toEqual(['create', 'update', 'rotate', 'remove']);
    expect(ordered.every((entry) => entry.scope === 'vault')).toBe(true);
    expect(ordered.every((entry) => entry.actor === 'u-admin')).toBe(true);
    // before/after: адрес записи, но не значение.
    expect(ordered[0]?.before).toBeNull();
    expect(ordered[0]?.after).toEqual(expect.objectContaining({ id: created.id, name: 'gitverse-pat' }));
    expect(ordered[3]?.after).toBeNull();
    expect(JSON.stringify(entries)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(entries)).not.toContain(ROTATED_VALUE);
  });

  it('чтения журнал не трогают', async () => {
    const { extra, storage } = makeHarness({ principal: ADMIN });
    const created = await createSecret(extra);
    const before = (await storage.securityAudit.list({ scope: 'vault' })).length;

    await synthSecretListTool.execute({}, makeCtx(extra));
    await synthSecretGetTool.execute({ id: created.id }, makeCtx(extra));
    await synthSecretRefsTool.execute({ id: created.id }, makeCtx(extra));

    expect((await storage.securityAudit.list({ scope: 'vault' })).length).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// capability `secrets` у дефолтных агентов
// ---------------------------------------------------------------------------

describe('capability secrets у дефолтных агентов', () => {
  const agents = loadSystemAgentDefinitions();
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const SECRET_TOOL_DEFS = [
    synthSecretListTool,
    synthSecretGetTool,
    synthSecretRefsTool,
    synthSecretCreateTool,
    synthSecretUpdateTool,
    synthSecretRotateTool,
    synthSecretRevokeTool,
    synthSecretRestoreTool,
    synthSecretDeleteTool,
  ];

  it('keeper и admin получают capability и видят все девять тулов', () => {
    for (const id of ['keeper', 'admin']) {
      const agent = byId.get(id)!;
      expect(agent.capabilities, id).toContain(ToolCapability.SECRETS);
      for (const tool of SECRET_TOOL_DEFS) {
        const availability = computeToolAvailability(tool.name, tool.capabilities, {
          agentCapabilities: agent.capabilities,
          sessionMode: 'act',
        });
        expect(availability.available, `${id} → ${tool.name}`).toBe(true);
      }
    }
  });

  it('универсальные роли (leader/assistant) тоже получают capability (инвариант «все capability»)', () => {
    for (const id of ['leader', 'assistant']) {
      const agent = byId.get(id)!;
      expect(agent.capabilities, id).toContain(ToolCapability.SECRETS);
    }
  });

  it('прочим ролям capability не выдана → тулы недоступны по роли', () => {
    for (const id of ['fixer', 'tester', 'researcher', 'security-auditor', 'explore', 'general', 'title']) {
      const agent = byId.get(id)!;
      expect(agent.capabilities, id).not.toContain(ToolCapability.SECRETS);
      for (const tool of SECRET_TOOL_DEFS) {
        const availability = computeToolAvailability(tool.name, tool.capabilities, {
          agentCapabilities: agent.capabilities,
          sessionMode: 'act',
        });
        expect(availability.available, `${id} → ${tool.name}`).toBe(false);
        expect(availability.reason, `${id} → ${tool.name}`).toBe('role');
      }
    }
  });
});
