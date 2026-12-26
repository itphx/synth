/**
 * ADR-164: MCP-серверы пакета расширения (`provides.mcp`) и их **секретный
 * доступ** (`provides.mcp[].auth`) — вынесено из `routes/packs.ts` (ADR-095:
 * шов вместо роста god-объекта).
 *
 * Правила секретов (инвариант 13/36, ADR-151/PROP-145):
 * - в манифесте — только **ссылка по имени** (`auth.secretName`), значения нет;
 * - значение передаётся write-only при установке (`secretValues`) и живёт в
 *   vault; в реестре MCP и в реестре пакетов — только `secretId`;
 * - **A**: значение передано → ядро создаёт/ротирует запись vault с
 *   каноническим именем `pack-<слаг>-<хеш>-<secretName>` (владелец — пакет) и
 *   привязывает её;
 * - **B**: значения нет, но у установщика есть право на instance-секрет
 *   (ADMIN/LEAD — `canUseSecret`) → привязывается существующая запись;
 * - иначе — `pending`: MCP-запись создаётся **выключенной**, привязку делает
 *   ADMIN (`POST /api/v2/packs/:name/bind-secret`);
 * - уже привязанный секрет переиспользуется, только если **URL записи не
 *   менялся**: смена URL установщиком без права = попытка увести секрет.
 */
import type { Context } from 'hono';
import {
  isPackSecretVaultName,
  nowISO,
  packSecretVaultName,
} from '@itphx/synth-shared';
import type {
  McpRegistryEntry,
  McpServerConfig,
  PackManifest,
  PackMcpProvide,
  PackMcpSecretAuth,
  VaultSecretKindSpec,
  VaultSecretMeta,
  VaultSecretScopeRef,
} from '@itphx/synth-shared';
import type { McpRegistryRepository } from '../../storage/ports/mcp-registry-repository.js';
import type {
  PackInstallation,
  PackSecretBinding,
  PackSecretPending,
  PackRepository,
} from '../../storage/ports/pack-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import { recordVaultAudit, vaultAuditSnapshot } from '../../security/vault-audit.js';

/** Потолок длины значения секрета в теле установки (защита от раздувания). */
export const PACK_SECRET_VALUE_MAX = 16 * 1024;

/** Потолок числа значений секретов в одной установке. */
export const PACK_SECRET_VALUES_MAX = 16;

/** Ссылка на скоуп `instance` — единственный скоуп секретов пакета. */
export const INSTANCE_SECRETS_REF: VaultSecretScopeRef = { scope: 'instance', projectId: null };

/** Зависимости слоя секретов/реестра для MCP-пакета. */
export interface PackMcpDeps {
  mcpRegistry: McpRegistryRepository;
  secrets?: VaultSecretRepository;
  securityAudit?: SecurityAuditRepository;
  syncMcpManager?: () => Promise<void>;
}

/**
 * ADR-164: разбор write-only `secretValues` из тела установки.
 *
 * Проблемы — **без значений** (только имена). Нестроковые/пустые значения и
 * превышения лимитов отбрасываются с проблемой.
 */
export function readSecretValues(raw: unknown): {
  values: Record<string, string>;
  problems: string[];
} {
  const values: Record<string, string> = {};
  const problems: string[] = [];
  if (raw === undefined) return { values, problems };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    problems.push('secretValues: ожидается объект { имя: значение }');
    return { values, problems };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > PACK_SECRET_VALUES_MAX) {
    problems.push(`secretValues: не более ${PACK_SECRET_VALUES_MAX} значений`);
  }
  for (const [name, value] of entries) {
    if (typeof value !== 'string' || value === '') {
      problems.push(`secretValues.${name}: ожидается непустая строка`);
      continue;
    }
    if (value.length > PACK_SECRET_VALUE_MAX) {
      problems.push(`secretValues.${name}: значение длиннее ${PACK_SECRET_VALUE_MAX} символов`);
      continue;
    }
    values[name] = value;
  }
  return { values, problems };
}

/** Имена секретов, объявленные манифестом (`provides.mcp[].auth.secretName`). */
export function declaredSecretNames(manifest: PackManifest): Set<string> {
  const names = new Set<string>();
  for (const mcp of manifest.provides.mcp) {
    if (mcp.auth && mcp.auth.kind === 'secret') names.add(mcp.auth.secretName);
  }
  return names;
}

/** `secretValues` принимаются только для объявленных манифестом имён. */
export function secretValueProblems(
  manifest: PackManifest,
  values: Record<string, string>,
): string[] {
  const declared = declaredSecretNames(manifest);
  const problems: string[] = [];
  for (const name of Object.keys(values)) {
    if (!declared.has(name)) {
      problems.push(
        `secretValues.${name}: имя секрета не объявлено в манифесте ` +
          '(provides.mcp[].auth.secretName)',
      );
    }
  }
  return problems;
}

/** ADR-164: контекст установки — принципал и write-only значения секретов. */
export interface InstallSecretsContext {
  /** Кто устанавливает (id для `createdBy`/аудита; `null` — система). */
  actorId: string | null;
  /** Право привязать **существующий** instance-секрет (ADMIN/LEAD — `canUseSecret`). */
  canBindExisting: boolean;
  /** Значения секретов из тела установки (write-only; никуда не сохраняются). */
  values: Record<string, string>;
}

/** ADR-164: принципал установки и его право привязать существующий instance-секрет. */
export function installSecretsContextFor(
  c: Context,
  values: Record<string, string>,
  resolveUserId?: (c: Context) => string | undefined,
): InstallSecretsContext {
  const user = c.get('user' as never) as { id?: string; roles?: string[] } | undefined;
  const roles = Array.isArray(user?.roles) ? (user.roles as string[]) : [];
  return {
    actorId: user?.id ?? resolveUserId?.(c) ?? null,
    // То же правило, что у `canUseSecret` для instance-секрета: ADMIN/LEAD
    // (в standalone локальный владелец — ADMIN).
    canBindExisting: roles.includes('ADMIN') || roles.includes('LEAD'),
    values,
  };
}

/** `kindSpec` для `token`-секрета пакета (только заданные поля; дефолты — vault). */
export function packTokenKindSpec(auth: PackMcpSecretAuth): VaultSecretKindSpec | undefined {
  if (auth.secretKind === 'basic') return undefined;
  const spec: VaultSecretKindSpec = {};
  if (auth.header !== undefined) spec.header = auth.header;
  if (auth.prefix !== undefined) spec.prefix = auth.prefix;
  return Object.keys(spec).length > 0 ? spec : undefined;
}

/** Конфиг MCP-сервера из вклада пакета (`'problem'` — запись невозможна). */
export function buildMcpConfig(
  provide: PackMcpProvide,
  raw: Record<string, unknown> | undefined,
): { config: McpServerConfig } | { problem: string } {
  if (provide.transport === 'http') {
    const url = provide.url
      ?? (provide.port
        ? `http://127.0.0.1:${provide.port}${provide.path ?? ''}`
        : undefined);
    if (!url) {
      return { problem: `MCP «${provide.name}»: не задан url/port — запись пропущена` };
    }
    return {
      config: {
        type: 'http',
        url,
        ...(provide.description ? { description: provide.description } : {}),
        ...(provide.headers && Object.keys(provide.headers).length > 0
          ? { headers: provide.headers }
          : {}),
      },
    };
  }
  // stdio: команда в контракте манифеста отсутствует — берём из сырого вклада.
  const command = raw && typeof raw.command === 'string' ? raw.command : undefined;
  if (!command) {
    return {
      problem: `MCP «${provide.name}»: stdio-сервер без команды — запись пропущена`,
    };
  }
  const args = raw && Array.isArray(raw.args)
    ? raw.args.filter((a): a is string => typeof a === 'string')
    : undefined;
  const env = raw && typeof raw.env === 'object' && raw.env !== null && !Array.isArray(raw.env)
    ? Object.fromEntries(
        Object.entries(raw.env as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    : undefined;
  return {
    config: {
      type: 'stdio',
      command,
      ...(args && args.length > 0 ? { args } : {}),
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
      ...(provide.description ? { description: provide.description } : {}),
    },
  };
}

/** Результат разрешения секретного доступа MCP-сервера пакета. */
export type PackMcpSecretResolution =
  | {
      auth: { kind: 'secret'; secretId: string; scope: 'instance' };
      binding: PackSecretBinding;
    }
  | { pending: PackSecretPending };

/**
 * ADR-164: секретный доступ MCP-сервера пакета (`provides.mcp[].auth`).
 * Правила A/B/pending и защита от смены URL — см. шапку модуля.
 */
export async function resolvePackMcpSecret(
  deps: PackMcpDeps,
  packName: string,
  provide: PackMcpProvide,
  url: string,
  existing: McpRegistryEntry | null,
  prev: PackSecretBinding | undefined,
  ctx: InstallSecretsContext,
): Promise<PackMcpSecretResolution> {
  const auth = provide.auth;
  const secretName = auth && auth.kind === 'secret' ? auth.secretName : '';
  const pending = (reason: PackSecretPending['reason']): PackMcpSecretResolution => ({
    pending: { mcp: provide.name, secretName, reason },
  });
  const secrets = deps.secrets;
  if (!auth || auth.kind !== 'secret' || !secrets) {
    return pending('binding_not_allowed');
  }

  const vaultName = packSecretVaultName(packName, auth.secretName);
  const kindSpec = packTokenKindSpec(auth);

  // A: значение передано при установке — создать/ротировать пакетный секрет.
  const value = ctx.values[auth.secretName];
  if (value !== undefined) {
    const found = await secrets.findByName(INSTANCE_SECRETS_REF, vaultName);
    const before = vaultAuditSnapshot(found);
    let meta: VaultSecretMeta | null;
    if (found) {
      meta = await secrets.update(INSTANCE_SECRETS_REF, found.id, {
        value,
        ...(kindSpec !== undefined ? { kindSpec } : {}),
      });
    } else {
      meta = await secrets.create({
        name: vaultName,
        scope: 'instance',
        kind: auth.secretKind === 'basic' ? 'basic' : 'token',
        ...(kindSpec !== undefined ? { kindSpec } : {}),
        value,
        description: `Секрет пакета ${packName} для MCP «${provide.name}»`,
        createdBy: ctx.actorId,
      });
    }
    if (!meta) return pending('binding_not_allowed');
    await recordVaultAudit(deps.securityAudit, {
      actor: ctx.actorId ?? 'system',
      action: found ? 'rotate' : 'create',
      before,
      after: vaultAuditSnapshot(meta),
    });
    const binding: PackSecretBinding = {
      mcp: provide.name,
      secretName: auth.secretName,
      secretId: meta.id,
      vaultName,
      ownedByPack: true,
    };
    return { auth: { kind: 'secret', secretId: meta.id, scope: 'instance' }, binding };
  }

  // Уже привязанный секрет — переиспользуем, только если URL не менялся.
  const urlUnchanged =
    existing !== null
    && existing.config.type === 'http'
    && (existing.config.url ?? '') === url;
  if (prev && urlUnchanged) {
    const meta = await secrets.get(INSTANCE_SECRETS_REF, prev.secretId).catch(() => null);
    if (meta) {
      return { auth: { kind: 'secret', secretId: meta.id, scope: 'instance' }, binding: prev };
    }
  }

  // B: привязка существующего секрета — только с правом на instance-секрет.
  if (ctx.canBindExisting) {
    for (const candidate of [vaultName, auth.secretName]) {
      const meta = await secrets.findByName(INSTANCE_SECRETS_REF, candidate).catch(() => null);
      if (!meta) continue;
      await recordVaultAudit(deps.securityAudit, {
        actor: ctx.actorId ?? 'system',
        action: 'update',
        before: null,
        after: {
          op: 'bind',
          ...((vaultAuditSnapshot(meta) as Record<string, unknown>) ?? {}),
          mcp: provide.name,
          secretName: auth.secretName,
        },
      });
      const binding: PackSecretBinding = {
        mcp: provide.name,
        secretName: auth.secretName,
        secretId: meta.id,
        vaultName: candidate,
        ownedByPack: candidate === vaultName,
      };
      return { auth: { kind: 'secret', secretId: meta.id, scope: 'instance' }, binding };
    }
  }

  // Причина ожидания: записи vault вообще нет либо привязать не даёт право.
  const any = await secrets.findByName(INSTANCE_SECRETS_REF, auth.secretName).catch(() => null);
  return pending(any ? 'binding_not_allowed' : 'secret_not_found');
}

/** Итог установки MCP-серверов пакета. */
export interface PackMcpInstallOutcome {
  installed: string[];
  bindings: PackSecretBinding[];
  pending: PackSecretPending[];
}

/**
 * Установка MCP-серверов пакета (ADR-071 §2.5, ADR-164 — секретный доступ):
 * идемпотентный upsert записи реестра; сервер с непривязанным секретом
 * создаётся **выключенным** (иначе шумные 401 в менеджере).
 */
export async function installPackMcp(
  deps: PackMcpDeps,
  manifest: PackManifest,
  rawMcp: Record<string, unknown>[],
  problems: string[],
  ctx: InstallSecretsContext,
  prevInstall: PackInstallation | null,
): Promise<PackMcpInstallOutcome> {
  const installed: string[] = [];
  const bindings: PackSecretBinding[] = [];
  const pending: PackSecretPending[] = [];
  const prevBindings = prevInstall?.secretBindings ?? [];
  for (const [index, provide] of manifest.provides.mcp.entries()) {
    const raw = rawMcp[index];
    const built = buildMcpConfig(provide, raw);
    if ('problem' in built) {
      problems.push(built.problem);
      continue;
    }
    const existing = await deps.mcpRegistry.getByName(provide.name);
    let config: McpServerConfig = built.config;
    let enabled = true;
    let enabledByDefault = true;

    if (provide.auth && provide.auth.kind === 'secret') {
      const resolved = await resolvePackMcpSecret(
        deps,
        manifest.name,
        provide,
        built.config.url ?? '',
        existing,
        prevBindings.find((binding) => binding.mcp === provide.name),
        ctx,
      );
      if ('pending' in resolved) {
        pending.push(resolved.pending);
        // Секрет не привязан — не подключаем (иначе шумные 401 в менеджере).
        enabled = false;
        enabledByDefault = false;
      } else {
        bindings.push(resolved.binding);
        config = { ...config, auth: resolved.auth };
      }
    }
    // `enabledByDefault: true` — иначе сервер не попадёт в дефолты новых
    // сессий (ADR-071 §2.4, `toDefaultServers`).
    config = { ...config, enabledByDefault };
    if (existing) {
      await deps.mcpRegistry.update(existing.id, {
        config,
        origin: 'instance',
        enabled,
        enabledByDefault,
      });
    } else {
      await deps.mcpRegistry.add({
        name: provide.name,
        config,
        origin: 'instance',
        enabled,
        enabledByDefault,
      });
    }
    installed.push(provide.name);
  }
  if (installed.length > 0) await deps.syncMcpManager?.();
  return { installed, bindings, pending };
}

/**
 * ADR-164: снятие пакета — пакетные секреты (`ownedByPack`) отзываются и
 * удаляются; привязанный администратором «обычный» секрет остаётся у владельца.
 */
export async function uninstallPackSecrets(
  deps: Pick<PackMcpDeps, 'secrets' | 'securityAudit'>,
  packName: string,
  record: PackInstallation,
): Promise<void> {
  const secrets = deps.secrets;
  if (!secrets) return;
  for (const binding of record.secretBindings ?? []) {
    if (!binding.ownedByPack) continue;
    const meta = await secrets.revoke(INSTANCE_SECRETS_REF, binding.secretId).catch(() => null);
    await secrets.remove(INSTANCE_SECRETS_REF, binding.secretId).catch(() => false);
    await recordVaultAudit(deps.securityAudit, {
      actor: 'system',
      action: 'remove',
      before: vaultAuditSnapshot(meta),
      after: { op: 'pack_uninstall', pack: packName, mcp: binding.mcp, vaultName: binding.vaultName },
    });
  }
}

/** Итог привязки секрета к MCP-записи пакета (`bindSecretToPack`). */
export type BindSecretOutcome =
  | {
      ok: true;
      mcp: string;
      secretId: string;
      secretName: string;
      record: PackInstallation;
    }
  | { ok: false; status: 400 | 404 | 409 | 503; error: Record<string, unknown> };

/**
 * ADR-164: привязка секрета vault к MCP-записи пакета (вызывает ADMIN):
 * запись реестра получает ссылку `auth.kind='secret'`, включается, пакет
 * помнит привязку (`secretBindings`), запись удаляется из `pending`.
 */
export async function bindSecretToPack(args: {
  deps: PackMcpDeps & { packs: PackRepository };
  record: PackInstallation;
  manifest: PackManifest;
  body: { mcp?: unknown; secretId?: unknown; secretName?: unknown };
  actorId: string | null;
}): Promise<BindSecretOutcome> {
  const { deps, record, manifest, body, actorId } = args;
  const packName = record.name;
  const mcpName = typeof body.mcp === 'string' ? body.mcp.trim() : '';
  const provide = manifest.provides.mcp.find((m) => m.name === mcpName);
  if (mcpName === '' || !provide) {
    return {
      ok: false,
      status: 400,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Некорректное тело запроса',
        problems: ['mcp: укажите имя MCP-сервера из манифеста пакета'],
      },
    };
  }
  if (!provide.auth || provide.auth.kind !== 'secret') {
    return {
      ok: false,
      status: 400,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Некорректное тело запроса',
        problems: [`MCP «${mcpName}»: пакет не объявляет секретный доступ (provides.mcp[].auth)`],
      },
    };
  }
  const secrets = deps.secrets;
  if (!secrets) {
    return {
      ok: false,
      status: 503,
      error: { code: 'SECRETS_UNAVAILABLE', message: 'Слой секретов недоступен' },
    };
  }
  const secretId = typeof body.secretId === 'string' ? body.secretId.trim() : '';
  const secretName = typeof body.secretName === 'string' ? body.secretName.trim() : '';
  if (secretId === '' && secretName === '') {
    return {
      ok: false,
      status: 400,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Некорректное тело запроса',
        problems: ['укажите secretId или secretName'],
      },
    };
  }
  const meta = secretId !== ''
    ? await secrets.get(INSTANCE_SECRETS_REF, secretId)
    : await secrets.findByName(INSTANCE_SECRETS_REF, secretName);
  if (!meta) {
    return {
      ok: false,
      status: 404,
      error: {
        code: 'SECRET_NOT_FOUND',
        message: 'Секрет не найден (instance)',
        details: { secretId: secretId || undefined, secretName: secretName || undefined },
      },
    };
  }
  if (meta.state !== 'active') {
    return {
      ok: false,
      status: 409,
      error: {
        code: 'SECRET_NOT_ACTIVE',
        message: `Секрет «${meta.name}» в состоянии «${meta.state}» — привязать можно только активный`,
        details: { state: meta.state },
      },
    };
  }

  const entry = await deps.mcpRegistry.getByName(mcpName);
  if (!entry) {
    return {
      ok: false,
      status: 404,
      error: { code: 'NOT_FOUND', message: `MCP «${mcpName}» не найден в реестре` },
    };
  }

  // Ссылка — как у любого MCP-коннектора с секретом vault (PROP-145):
  // в реестре только `secretId`, значений там нет.
  const config: McpServerConfig = {
    ...entry.config,
    auth: { kind: 'secret', secretId: meta.id, scope: 'instance' },
    enabledByDefault: true,
  };
  await deps.mcpRegistry.update(entry.id, { config, enabled: true, enabledByDefault: true });
  await deps.syncMcpManager?.();

  const binding: PackSecretBinding = {
    mcp: mcpName,
    secretName: provide.auth.secretName,
    secretId: meta.id,
    vaultName: meta.name,
    ownedByPack: isPackSecretVaultName(packName, meta.name),
  };
  const secretBindings = [
    ...(record.secretBindings ?? []).filter((b) => b.mcp !== mcpName),
    binding,
  ];
  const pending = (record.pendingSecretBindings ?? []).filter((p) => p.mcp !== mcpName);
  const next: PackInstallation = { ...record, secretBindings, updatedAt: nowISO() };
  if (pending.length > 0) next.pendingSecretBindings = pending;
  else delete next.pendingSecretBindings;
  await deps.packs.save(next);

  await recordVaultAudit(deps.securityAudit, {
    actor: actorId ?? 'system',
    action: 'update',
    before: null,
    after: { op: 'bind', pack: packName, mcp: mcpName, secretId: meta.id, vaultName: meta.name },
  });

  return { ok: true, mcp: mcpName, secretId: meta.id, secretName: meta.name, record: next };
}
